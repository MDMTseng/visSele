#include "envcache.h"
#include "LiteLocator.h"
#include "sbmlite.h"
#include "sbmlite_auto.h"
#include "edge_refine.h"
#include "sbmlite_down.h"
#include <opencv2/imgproc.hpp>
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <mutex>
#include <immintrin.h>
#include <chrono>

namespace {
// sbm-lite's pixel-scan and verify buffers are process-global ("serial API").
std::mutex g_lite_mutex;

// Largest coarse angle step. LITE_AUTO derives up to 7.5-15 deg, which on a part
// 500 px in radius leaves the caliper start 30 px from the edge, out of its 16 px
// reach; 4 deg cut the wrong poses on 163 recipes from 25 to 18 of 652 clean frames.
constexpr float kMaxStepDeg = 4.0f;
// verifyCap / minVisible that LITE_AUTO=1 turns on for parts that are not small.
constexpr int   kFineFrom = 6;            // coarse factors from here up get a finer second opinion
constexpr float kVerifyCap = 2.0f;
constexpr int   kSmallSide = 96;
// Final check on the taught edge points: calipers of +-kCheckHalf px.
constexpr int   kCheckHalf = 6, kPolishHalf = 3, kEdgePoints = 160;
constexpr float kResidualZero = 3.0f;    // mean distance at which the quality is 0
// Below kGood the pose is searched for again nearby; kMin is what is reported at all.
constexpr float kGood = 0.80f, kMin = 0.25f;
// Share of the edge points that must be there. On 246 recipes x 5 frames every
// right pose had 86 % or more and every wrong one 75 % or less; the def's
// shape_min_score applies on top when it is higher.
constexpr float kMinShare = 0.60f;
// (All edges present does NOT mean right: ok89 and ok99 the wrong way round have
// 98 % at a residual of 0.6-1.1 px. Only kGood may end the search early.)
// The nearby search runs on a distance map of the edges round the part, at a
// quarter size: the whole frame at half size took 30-50 ms, this 1-3.
constexpr int   kMapScale = 4, kSearchPx = 28, kSearchStep = 4, kSearchPoints = 64, kStarts = 4;
constexpr float kSearchDeg = 5.0f, kMapCap = 5.0f;
constexpr int   kSearchCells = kSearchPx / kSearchStep, kSearchSide = 2 * kSearchCells + 1;
static_assert(kSearchStep == kMapScale, "lookNear shifts by whole map cells");
// Other coarse candidates worth measuring: nearly as similar as the best one.
constexpr float kRivalShare = 0.90f;
constexpr int   kRivals = 6;
// ...and when nothing found so far checks out, less similar ones too.
constexpr float kDesperateShare = 0.70f;
constexpr int   kDesperate = 16;
// Same place, same face, closer than this in angle: the same answer, which the
// first one's own refine already settled (the coarse stage returns neighbours).
constexpr float kSameDeg = 20.0f;
// A rival is refined only when its edges lie about as close as the holder's do
// (mean distance on the edge map): refining costs a few ms.
constexpr float kCostSlack = 0.35f;
// How well the part matches ITSELF the wrong way round is measured when it is taught
// (Impl::confusable). An answer this much better than that needs no rivals tried.
constexpr float kSure = 0.15f;
// A part a little off size or skewed: 1 % on a part 1000 px in radius puts its ends
// 10 px off, out of every caliper, and it was reported as not there. When no rigid
// pose checks out the taught edges may stretch by this much (singular values).
constexpr float kMaxStretch = 0.05f;
constexpr int   kStretchHalf = 10;
constexpr float kStretchCost = 1.5f;     // quality lost per unit of stretch: rigid wins a tie
constexpr float kTwinStep = 6.0f, kTwinCost = 2.5f;   // deg; mean distance in map cells worth refining
// The wrong ways round kept, to step straight from one of them to the right one.
constexpr float kTwinQuality = 0.15f;
constexpr int   kTwins = 6, kTwinTries = 3;
// A ring: every way round finds this share of the edges, this close. Its angle means nothing.
constexpr float kRoundShare = 0.95f, kRoundResidual = 1.2f;
// The part is found on the picture at a quarter size: shrinking costs one read of
// the frame, everything after it is small, and a part 1 % off size is 2 px off
// there instead of 10. Smaller parts keep more of it for the coarse search.
constexpr int   kShrink = 4, kShrinkSide = 100, kShrinkPart = 160;   // px, full size: least short / long side
constexpr int   kFineCoarse = 400;       // long side under which the coarse search runs at 1/8, not 1/16
// Which way round is then read from the full picture, at the edges the two ways do
// NOT share: at least kTell px from any edge of the other way. A few hooks at the
// ends of a wire decide nothing in an average over the outline (ok204).
constexpr float kTell = 7.0f;
constexpr int   kTellLeast = 10, kTellPoints = 48, kTellReach = 3;
constexpr float kTellStep = 0.4f;        // an edge there: this share of the part's own typical step
constexpr float kTellMargin = 0.25f;     // and this much more of them than for the way round in hand
constexpr float kTwinLead = 0.02f;       // no such edges: the way round that fits better by this
constexpr float kTellQuality = 0.25f;    // only twins that could look as good as the pose in hand
constexpr int   kBoxMargin = 30;         // background around the part, for polarity and noise; also
                                         // what a loosely registered silhouette is off by (~15 px)
constexpr float kEncloses = 0.80f;       // a region covering less of the part than this is a cut

// The mirror axis is only a convention (which way the back side is "unturned").
// Axis 0 makes sbm-lite's back angle equal ours; it can be set by env only.
void set_axis_convention()
{
#ifdef _WIN32
  _putenv_s("LITE_AXIS", "0");
#else
  setenv("LITE_AXIS", "0", 1);
#endif
}
float wrap180(float a) { a = std::fmod(a + 180.0f, 360.0f); if (a < 0) a += 360.0f; return a - 180.0f; }
}

// sum[v][u] += m[k][v * row + u] over k in order, u < 16 (column 15 is spare): the scalar loop lane for lane.
// The window's 16th column is inside the map's border.
__attribute__((target("avx2"))) static void windowSumsKernel(const float *const *m, int np, size_t row, float (*sum)[kSearchSide + 1])
{
  for (int v = 0; v < kSearchSide; v++)
  {
    __m256 a = _mm256_setzero_ps(), b = _mm256_setzero_ps();
    for (int k = 0; k < np; k++) { const float *p = m[k] + v * row; a = _mm256_add_ps(a, _mm256_loadu_ps(p)); b = _mm256_add_ps(b, _mm256_loadu_ps(p + 8)); }
    _mm256_storeu_ps(sum[v], a); _mm256_storeu_ps(sum[v] + 8, b);
  }
}
static bool windowSumsAvx2(const float *const *m, int np, size_t row, float (*sum)[kSearchSide + 1])
{
  static const bool ok = __builtin_cpu_supports("avx2") && !envcache::get("LITE_SCALAR_WINDOW");
  if (!ok) return false;
  windowSumsKernel(m, np, row, sum); return true;
}
static_assert(kSearchSide + 1 == 16, "two vectors a row");

struct LiteLocator::Impl
{
  sbmlite::Engine engine;
  // The same part taught at half the coarse factor, asked only when nothing the
  // first one found checks out (ok76: a wide U whose top bar is all it has at /8).
  std::unique_ptr<sbmlite::Engine> fine;
  sbmlite::Params cfg;
  cv::Rect box;                    // taught box, on the picture taught
  edge_refine::Model edge[2];      // front, back: the taught edge points, for the final check
  edge_refine::Config check;
  struct Fit
  {
    cv::Vec3f pose; int side = 0, used = 0; float residual = -1, quality = 0; bool settled = false;   // settled: a ring found at another size
  };
  mutable cv::Mat padded;          // locate's frame buffer
  std::vector<int> sparse;         // which of them the nearby search uses
  float radius = 100, reach = 100, strength = 10;   // RMS and largest distance from the origin; typical edge gradient
  bool dark = false, masked = false;
  float confusableStretched = 0;   // the same with the stretch below allowed
  float confusable = 0;            // best quality of a wrong way round on the taught picture itself
  std::vector<Fit> twins;          // wrong poses of the part on its own picture (relative to the origin), best first
  bool round = false;
  Options opt;
  int shrink = 1;                  // the pictures teach() and locate() work on are this much smaller
  float step = 0;                  // typical grey step across the part's edge, full size
  // For twins[i]: edges the part has only the wrong way round / only the right way,
  // in full-size px. Both empty: the two ways cannot be told apart.
  struct Tell { std::vector<edge_refine::Point> wrong, right; };
  std::vector<Tell> tells;
  mutable cv::Mat small;

  // Lazily built, and only round the poses asked about: a frame whose first
  // answer checks out never pays for it.
  struct EdgeMap
  {
    // Capped, with a border of kMapCap wide enough for any shift of a point inside.
    cv::Mat dist; cv::Rect area;     // area: scene px covered (without the border), multiples of kMapScale
    static constexpr int kPad = 2 * kSearchCells + 1;
    // The cell of a point, moved into the border when it is off the map.
    const float *cell(float x, float y) const
    {
      const int u = cvFloor((x - area.x) / kMapScale), v = cvFloor((y - area.y) / kMapScale);
      const int in = kPad - kSearchCells;   // a window round this cell still fits
      return dist.ptr<float>(std::min(std::max(v, -in), dist.rows - 2 * kPad + in - 1) + kPad)
                           + std::min(std::max(u, -in), dist.cols - 2 * kPad + in - 1) + kPad;
    }
    static constexpr int kHalo = 8;
    // Rows [from, to) of the map of `src`.
    void band(const cv::Mat &src, int from, int to, int gate)
    {
      const int rows = src.rows / kMapScale, cols = src.cols / kMapScale;
      const int a = std::max(0, from - kHalo), n = std::min(rows, to + kHalo) - a;
      // cv::resize(INTER_AREA) to a quarter is the rounded 4x4 box mean, and of cv::Sobel(3x3, BORDER_REFLECT_101)
      // only |gx| + |gy| > gate is used: both done here, without OpenCV's per-call filter set-up.
      static thread_local cv::Mat s; static thread_local std::vector<uint8_t> edge; static thread_local std::vector<int> xl, xr;
      const cv::Mat in = src.rowRange(a * kMapScale, (a + n) * kMapScale);
      s.create(n, cols, CV_8U);
      // OpenCV's area-fast path: the 4x4 sum times 1/16, rounded half to even
      static thread_local std::vector<uint16_t> colsum; colsum.resize(4 * cols);
      for (int y = 0; y < n; y++)
      {
        const uint8_t *r0 = in.ptr<uint8_t>(4 * y), *r1 = in.ptr<uint8_t>(4 * y + 1), *r2 = in.ptr<uint8_t>(4 * y + 2), *r3 = in.ptr<uint8_t>(4 * y + 3);
        uint16_t *cs = colsum.data();
        for (int j = 0; j < 4 * cols; j++) cs[j] = (uint16_t)(r0[j] + r1[j] + r2[j] + r3[j]);
        uint8_t *o = s.ptr<uint8_t>(y);
        for (int x = 0; x < cols; x++)
        {
          const int t = cs[4 * x] + cs[4 * x + 1] + cs[4 * x + 2] + cs[4 * x + 3];
          const int q = t >> 4, rem = t & 15;
          o[x] = (uint8_t)(q + (rem > 8 || (rem == 8 && (q & 1))));
        }
      }
      edge.resize(size_t(n) * cols); xl.resize(cols); xr.resize(cols);
      for (int x = 0; x < cols; x++) { xl[x] = x ? x - 1 : (cols > 1 ? 1 : 0); xr[x] = x + 1 < cols ? x + 1 : (cols > 1 ? cols - 2 : 0); }
      for (int y = 0; y < n; y++)
      {
        const uint8_t *p = s.ptr<uint8_t>(y ? y - 1 : (n > 1 ? 1 : 0)), *c = s.ptr<uint8_t>(y), *q = s.ptr<uint8_t>(y + 1 < n ? y + 1 : (n > 1 ? n - 2 : 0));
        uint8_t *e = edge.data() + size_t(y) * cols;
        const auto at = [&](int x, int l, int r) {
          const int gx = (p[r] - p[l]) + 2 * (c[r] - c[l]) + (q[r] - q[l]);
          const int gy = (q[l] - p[l]) + 2 * (q[x] - p[x]) + (q[r] - p[r]);
          return (uint8_t)(std::abs(gx) + std::abs(gy) > gate); };
        e[0] = at(0, xl[0], xr[0]);
        for (int x = 1; x < cols - 1; x++) e[x] = at(x, x - 1, x + 1);
        if (cols > 1) e[cols - 1] = at(cols - 1, xl[cols - 1], xr[cols - 1]);
      }
      static const bool check = envcache::get("LITE_MAP_BUILD_CHECK") != nullptr;
      if (check)
      {
        cv::Mat s2, gx, gy;
        cv::resize(in, s2, cv::Size(cols, n), 0, 0, cv::INTER_AREA);
        if (cv::countNonZero(s2 != s)) { fprintf(stderr, "MAPCHECK resize\n"); abort(); }
        cv::Sobel(s2, gx, CV_16S, 1, 0, 3); cv::Sobel(s2, gy, CV_16S, 0, 1, 3);
        for (int y = 0; y < n; y++) for (int x = 0; x < cols; x++)
          if ((std::abs((int)gx.at<short>(y, x)) + std::abs((int)gy.at<short>(y, x)) > gate) != (edge[size_t(y) * cols + x] != 0)) { fprintf(stderr, "MAPCHECK sobel\n"); abort(); }
      }
      // cv::distanceTransform(DIST_L2, 3), the same 16.16 weights and the same numbers,
      // with the three neighbours of the row above taken a vector at a time.
      const int hv = cvRound(0.955f * 65536), diag = cvRound(1.3693f * 65536), far = 1 << 28;
      cv::Mat work(n + 2, cols + 2, CV_32S, cv::Scalar(far));
      for (int y = 0; y < n; y++)
      {
        const uint8_t *e = edge.data() + size_t(y) * cols;
        const int *up = work.ptr<int>(y) + 1; int *d = work.ptr<int>(y + 1) + 1;
        for (int x = 0; x < cols; x++)
        {
          const int near = std::min(up[x] + hv, std::min(up[x - 1], up[x + 1]) + diag);
          d[x] = e[x] ? 0 : near;
        }
        for (int x = 0, left = far; x < cols; x++) d[x] = left = std::min(d[x], left + hv);
      }
      for (int y = n - 1; y >= from - a; y--)
      {
        const int *dn = work.ptr<int>(y + 2) + 1; int *d = work.ptr<int>(y + 1) + 1;
        for (int x = 0; x < cols; x++)
        {
          const int near = std::min(dn[x] + hv, std::min(dn[x - 1], dn[x + 1]) + diag);
          d[x] = std::min(d[x], near);
        }
        for (int x = cols - 1, right = far; x >= 0; x--) d[x] = right = std::min(d[x], right + hv);
        if (y + a >= to) continue;
        float *o = dist.ptr<float>(y + a + kPad);
        for (int x = 0; x < kPad; x++) o[x] = o[x + kPad + cols] = kMapCap;
        for (int x = 0; x < cols; x++) o[x + kPad] = std::min(kMapCap, d[x] * (1.0f / 65536));
      }
    }
    void build(const cv::Mat &scene, float gate, cv::Rect want)
    {
      const int k = 8 * kMapScale;   // a coarse lattice, so near repeats reuse the map
      const int x0 = std::max(0, want.x) / k * k, y0 = std::max(0, want.y) / k * k;
      const int x1 = std::min(scene.cols / kMapScale * kMapScale, (want.br().x + k - 1) / k * k);
      const int y1 = std::min(scene.rows / kMapScale * kMapScale, (want.br().y + k - 1) / k * k);
      cv::Rect r(x0, y0, x1 - x0, y1 - y0);
      if (r.width < k || r.height < k || (!dist.empty() && (r & area) == r)) return;
      if (!dist.empty()) r |= area;
      area = r;
      // In bands: a capped distance depends only on the edges within kHalo rows, so
      // the split does not show in the result.
      const int rows = r.height / kMapScale, cols = r.width / kMapScale, t = std::max(1, (int)std::lround(gate * 8));
      dist.create(rows + 2 * kPad, cols + 2 * kPad, CV_32F);
      dist.rowRange(0, kPad).setTo(kMapCap); dist.rowRange(kPad + rows, rows + 2 * kPad).setTo(kMapCap);
      const int bands = std::max(1, std::min(std::min(2, cv::getNumThreads()), rows / (4 * kHalo)));
      cv::parallel_for_(cv::Range(0, bands), [&](const cv::Range &part) {
        for (int i = part.start; i < part.end; i++) band(scene(r), rows * i / bands, rows * (i + 1) / bands, t);
      }, bands);
    }
  };

  void measure(const cv::Mat &scene, Fit &f) const
  {
    edge_refine::Config c = check; c.half = kCheckHalf; c.iterations = 1;
    edge_refine::Stats st; edge[f.side].refine(scene, f.pose, st, c);
    // A pose too far off to solve from (under 12 edges, or a step over 5 px) leaves both unset.
    f.used = st.used; f.residual = st.used ? st.residual : -1;
    f.quality = st.used ? (float)st.used / edge[f.side].points.size() * std::max(0.0f, 1.0f - st.residual / kResidualZero) : 0.0f;
  }
  // Calipers from a start that is already within a few px, then a tight pass that
  // clutter cannot pull on.
  bool refine(const cv::Mat &scene, Fit &f, int half) const
  {
    edge_refine::Config c = check; c.half = half; c.iterations = 2;
    edge_refine::Stats st; Fit g = f;
    for (int k = 0; k < 4; k++)   // most starts are settled after one or two rounds
    {
      const cv::Vec3f was = g.pose; g.pose = edge[f.side].refine(scene, was, st, c);
      if (!st.accepted) { if (k == 0) return false; break; }
      if (std::hypot(g.pose[0] - was[0], g.pose[1] - was[1]) + std::fabs(g.pose[2] - was[2]) * (float)(CV_PI / 180) * radius < 0.3f) break;
    }
    c.half = kPolishHalf; c.iterations = 3; c.robust = edge_refine::ROBUST_TUKEY;
    edge_refine::Stats ps; const cv::Vec3f q = edge[f.side].refine(scene, g.pose, ps, c);
    if (ps.accepted) g.pose = q;
    measure(scene, g);
    if (g.quality <= f.quality) return false;
    f = g; return true;
  }
  cv::Rect around(const Fit &f) const
  {
    const int r = (int)std::ceil(reach) + kSearchPx + (int)(kMapCap * kMapScale);
    return cv::Rect(cvRound(f.pose[0]) - r, cvRound(f.pose[1]) - r, 2 * r, 2 * r);
  }
  // stretch() for a ring: its turn is not to be solved for, so only sizes are tried.
  bool resize(const cv::Mat &scene, Fit &f) const
  {
    const Fit was = f;
    for (float k = 1 - kMaxStretch; k < 1 + kMaxStretch + 1e-4f; k += 0.005f)
    {
      const double A[4] = {k, 0, 0, k};
      edge_refine::Model m = edge[f.side].transformed(A);
      for (auto &q : m.points) q.n *= 1 / k;
      edge_refine::Config c = check; c.half = kStretchHalf; c.iterations = 3;
      edge_refine::Stats st; const cv::Vec3f at = m.refine(scene, was.pose, st, c);
      if (!st.accepted) continue;
      c.half = kCheckHalf; c.iterations = 1; m.refine(scene, at, st, c);
      if (!st.used) continue;
      const float quality = (float)st.used / m.points.size() * std::max(0.0f, 1.0f - st.residual / kResidualZero) - kStretchCost * std::fabs(k - 1);
      if (quality > f.quality) { f.quality = quality; f.used = st.used; f.residual = st.residual + std::fabs(k - 1) * radius; f.pose = cv::Vec3f(at[0], at[1], was.pose[2]); }
    }
    f.settled = f.used >= kRoundShare * edge[f.side].points.size();
    return f.quality > was.quality;
  }
  // The edges under a linear map near f's pose instead of a rigid one. The pose
  // reported is the rigid one nearest to it, which is what the measurements are
  // placed by; residual is how far the edges are from THAT (the deformation shows).
  bool stretch(const cv::Mat &scene, Fit &f) const
  {
    const auto &m = edge[f.side];
    if (round) return resize(scene, f);
    const double a = f.pose[2] * CV_PI / 180, cs = std::cos(a), sn = std::sin(a);
    double best[6]; edge_refine::Model::LinearStats bs; bool ok = false;
    const auto within = [](const double *L) {
      const double e = (L[0] + L[3]) / 2, g = (L[0] - L[3]) / 2, h = (L[2] + L[1]) / 2, k = (L[2] - L[1]) / 2;
      const double q = std::hypot(e, k), w = std::hypot(g, h);
      return q + w <= 1 + kMaxStretch && q - w >= 1 - kMaxStretch; };
    for (double k : {1.0, 0.98, 1.02, 0.96, 1.04})
    {
      if (ok && bs.inliers >= 0.85 * m.points.size()) break;
      double L[4] = {cs * k, -sn * k, sn * k, cs * k}, t[2] = {f.pose[0], f.pose[1]};
      edge_refine::Config c = check; c.half = kStretchHalf; c.iterations = 4; c.warm = 2;
      edge_refine::Model::LinearStats st;
      if (!m.refineLinear(scene, 2, L, t, st, c) && !m.refineLinear(scene, 1, L, t, st, c)) continue;   // affine, else similarity
      c.half = kCheckHalf; c.iterations = 2; c.warm = 0;
      if (!m.refineLinear(scene, 2, L, t, st, c) && !m.refineLinear(scene, 1, L, t, st, c)) continue;
      if (!within(L) || (ok && st.inliers <= bs.inliers)) continue;
      ok = true; bs = st; std::copy(L, L + 4, best); best[4] = t[0]; best[5] = t[1];
    }
    if (!ok) return false;
    // Nearest rigid pose over the edge points.
    double px = 0, py = 0, qx = 0, qy = 0; const double n = (double)m.points.size();
    const auto at = [&](const cv::Point2f &p) { return cv::Point2d(best[0] * p.x + best[1] * p.y + best[4], best[2] * p.x + best[3] * p.y + best[5]); };
    for (const auto &q : m.points) { const auto z = at(q.p); px += q.p.x / n; py += q.p.y / n; qx += z.x / n; qy += z.y / n; }
    double dot = 0, cross = 0;
    for (const auto &q : m.points) { const auto z = at(q.p); const double ux = q.p.x - px, uy = q.p.y - py, vx = z.x - qx, vy = z.y - qy; dot += ux * vx + uy * vy; cross += ux * vy - uy * vx; }
    const double w = std::atan2(cross, dot), c = std::cos(w), d = std::sin(w);
    Fit g = f;
    g.pose = cv::Vec3f((float)(qx - (c * px - d * py)), (float)(qy - (d * px + c * py)), (float)(w * 180 / CV_PI));
    double off = 0, strain = 0;
    for (const auto &q : m.points)
    {
      const auto z = at(q.p); const double ex = z.x - (c * q.p.x - d * q.p.y + g.pose[0]), ey = z.y - (d * q.p.x + c * q.p.y + g.pose[1]);
      off += std::hypot(ex, ey) / n; strain += (ex * ex + ey * ey) / n;
    }
    g.used = bs.used; g.residual = bs.residual + (float)off;
    g.quality = (float)bs.used / m.points.size() * std::max(0.0f, 1.0f - bs.residual / kResidualZero) - kStretchCost * (float)std::sqrt(strain) / radius;
    if (g.quality <= f.quality) return false;
    f = g; return true;
  }
  void build(const cv::Mat &scene, EdgeMap &map, cv::Rect want) const
  { map.build(scene, std::max(check.min_grad, 0.4f * strength), want); }
  void build(const cv::Mat &scene, EdgeMap &map, const Fit &f) const { build(scene, map, around(f)); }
  float mapCost(const EdgeMap &map, const Fit &f) const
  {
    const float a = f.pose[2] * (float)(CV_PI / 180), c = std::cos(a), s = std::sin(a);
    float sum = 0;
    for (int i : sparse)
    {
      const auto &p = edge[f.side].points[i].p;
      sum += *map.cell(c * p.x - s * p.y + f.pose[0], s * p.x + c * p.y + f.pose[1]);
    }
    return sum / sparse.size();
  }
  struct Start { float cost; cv::Vec3f p; };
  // The best poses within +-kSearchPx, +-kSearchDeg by distance to the nearest edge,
  // cheapest first, no two alike.
  std::vector<Start> lookNear(const cv::Mat &scene, EdgeMap &map, const Fit &f, int starts) const
  {
    build(scene, map, f);
    std::vector<Start> all;
    const float dstep = std::min(1.5f, std::max(0.25f, (float)(kSearchStep / radius * 180.0 / CV_PI)));
    const auto &pts = edge[f.side].points;
    // A step is one map cell, so a point adds its whole window of shifts at once.
    const size_t row = map.dist.step1();
    for (float da = -kSearchDeg; da <= kSearchDeg + 1e-3f; da += dstep)
    {
      const float a = (f.pose[2] + da) * (float)(CV_PI / 180), c = std::cos(a), s = std::sin(a);
      float sum[kSearchSide][kSearchSide + 1] = {};
      const float *ms[kSearchPoints]; int np = 0;
      for (int i : sparse)
      {
        const auto &p = pts[i].p;
        ms[np++] = map.cell(c * p.x - s * p.y + f.pose[0], s * p.x + c * p.y + f.pose[1]) - kSearchCells * row - kSearchCells;
      }
      if (!windowSumsAvx2(ms, np, row, sum))
        for (int k = 0; k < np; k++) { const float *m = ms[k]; for (int v = 0; v < kSearchSide; v++, m += row) for (int u = 0; u < kSearchSide; u++) sum[v][u] += m[u]; }
      for (int v = 0; v < kSearchSide; v++) for (int u = 0; u < kSearchSide; u++)
        all.push_back({sum[v][u] / sparse.size(), cv::Vec3f(f.pose[0] + (u - kSearchCells) * kSearchStep, f.pose[1] + (v - kSearchCells) * kSearchStep, f.pose[2] + da)});
    }
    const size_t keep = std::min<size_t>(all.size(), 400);   // only the best few are looked at
    std::partial_sort(all.begin(), all.begin() + keep, all.end(), [](const Start &a, const Start &b) { return a.cost < b.cost; });
    all.resize(keep);
    std::vector<Start> out;
    for (const auto &st : all)
    {
      if ((int)out.size() >= starts) break;
      bool near = false;
      for (const auto &t : out)
        near |= std::hypot(t.p[0] - st.p[0], t.p[1] - st.p[1]) + std::fabs(t.p[2] - st.p[2]) * (float)(CV_PI / 180) * radius < 2.5f * kSearchStep;
      if (!near) out.push_back(st);
    }
    return out;
  }
  // f becomes the refined start when that is better.
  // Returns where it ended.
  Fit tryStart(const cv::Mat &scene, Fit &f, const Start &st, int half = 10) const
  {
    Fit g; g.side = f.side; g.pose = st.p; refine(scene, g, half);
    if (g.quality > f.quality) f = g;
    return g;
  }
  // Distance between two poses of the same side, in px at the part's radius.
  float apart(const cv::Vec3f &a, const cv::Vec3f &b) const
  { return std::hypot(a[0] - b[0], a[1] - b[1]) + std::fabs(wrap180(a[2] - b[2])) * (float)(CV_PI / 180) * radius; }
  bool good(const Fit &f) const
  { return f.quality >= kGood || f.settled || (round && f.used >= kRoundShare * edge[f.side].points.size() && f.residual <= kRoundResidual); }
  // A stretched fit that no wrong way round could reach by stretching.
  bool sure(const Fit &f) const { return f.quality >= std::max(kGood, confusableStretched + kSure); }
  // Turn and flip the part over its own taught picture, about its middle, and see how good a wrong pose can look.
  // small: the picture is the shrunk one, where a wire is 2-3 px wide and long calipers reach across it.
  void learnTwins(const cv::Mat &gray, cv::Point2f origin, bool small)
  {
    EdgeMap map; const auto &pts = edge[0].points;
    cv::Point2f mid(0, 0); for (const auto &q : pts) mid += q.p; mid *= 1.0f / pts.size();
    bool ring = true; confusable = 0;
    for (int side = 0; side < 2; side++)
    {
      if (!(opt.face > 0 ? side == 0 : opt.face < 0 ? side == 1 : true)) continue;
      const cv::Point2f m = side ? cv::Point2f(-mid.x, mid.y) : mid;
      for (float deg = -180; deg < 180 - 1e-3f; deg += kTwinStep)
      {
        if (side == 0 && (std::fabs(deg) < kSameDeg || (opt.angle_half < 180 && std::fabs(deg) > 2 * opt.angle_half + kSameDeg))) continue;
        const float a = deg * (float)(CV_PI / 180), c = std::cos(a), s = std::sin(a);
        Fit f; f.side = side;
        f.pose = cv::Vec3f(origin.x + mid.x - (c * m.x - s * m.y), origin.y + mid.y - (s * m.x + c * m.y), deg);
        const auto at = lookNear(gray, map, f, 2);
        if (at[0].cost > kTwinCost) { ring = false; continue; }
        for (const auto &st : at) { tryStart(gray, f, st); if (small && f.quality < kGood) tryStart(gray, f, st, 4); }
        confusable = std::max(confusable, f.quality);
        Fit e = f; stretch(gray, e); confusableStretched = std::max(confusableStretched, e.quality);
        if (f.quality >= kTwinQuality)
        {
          Fit t = f; t.pose[0] -= origin.x; t.pose[1] -= origin.y;
          auto it = std::find_if(twins.begin(), twins.end(), [&](const Fit &o) {
            return o.side == t.side && std::fabs(wrap180(o.pose[2] - t.pose[2])) < kTwinStep; });
          if (it == twins.end()) twins.push_back(t); else if (t.quality > it->quality) *it = t;
        }
        ring = ring && f.used >= kRoundShare * pts.size() && f.residual <= kRoundResidual;
      }
    }
    round = ring && confusable > 0;
    std::stable_sort(twins.begin(), twins.end(), [](const Fit &a, const Fit &b) { return a.quality > b.quality; });
    if ((int)twins.size() > kTwins) twins.resize(kTwins);
  }
  bool allowed(const Fit &f) const
  {
    if (opt.face > 0 ? f.side != 0 : opt.face < 0 ? f.side != 1 : false) return false;
    return opt.angle_half >= 180 || std::fabs(wrap180(f.pose[2] + (f.side ? 180.0f : 0.0f) - opt.angle_centre)) <= opt.angle_half + 1.0f;
  }
  // The pose of the part when f is its twin t.
  static Fit undo(const Fit &f, const Fit &t)
  {
    Fit g; g.side = f.side ^ t.side;
    const float deg = wrap180(f.pose[2] - (g.side ? -t.pose[2] : t.pose[2])), a = deg * (float)(CV_PI / 180), c = std::cos(a), s = std::sin(a);
    const float dx = g.side ? -t.pose[0] : t.pose[0], dy = t.pose[1];
    g.pose = cv::Vec3f(f.pose[0] - (c * dx - s * dy), f.pose[1] - (s * dx + c * dy), deg);
    return g;
  }
  // The largest grey step along the normal near a full-size point.
  static float stepAt(const cv::Mat &full, float x, float y, float nx, float ny)
  {
    float best = 0;
    for (int t = -kTellReach; t <= kTellReach; t++)
    {
      const int ax = cvRound(x + (t + 2) * nx), ay = cvRound(y + (t + 2) * ny), bx = cvRound(x + (t - 2) * nx), by = cvRound(y + (t - 2) * ny);
      if (std::min(std::min(ax, bx), std::min(ay, by)) < 0 || std::max(ax, bx) >= full.cols || std::max(ay, by) >= full.rows) continue;
      best = std::max(best, (float)full.at<uint8_t>(ay, ax) - (float)full.at<uint8_t>(by, bx));
    }
    return best;
  }
  // Share of the points (full size, front side) that have their edge under f.
  float present(const cv::Mat &full, const Fit &f, const std::vector<edge_refine::Point> &pts) const
  {
    if (pts.empty()) return 0;
    const float a = f.pose[2] * (float)(CV_PI / 180), c = std::cos(a), s = std::sin(a), m = f.side ? -1.0f : 1.0f;
    const float X = (f.pose[0] + 0.5f) * shrink - 0.5f, Y = (f.pose[1] + 0.5f) * shrink - 0.5f;
    int n = 0;
    for (const auto &q : pts)
    {
      const float px = m * q.p.x, nx = m * q.n.x;
      n += stepAt(full, X + c * px - s * q.p.y, Y + s * px + c * q.p.y, c * nx - s * q.n.y, s * nx + c * q.n.y) >= kTellStep * step;
    }
    return (float)n / pts.size();
  }
  // Learnt on the full picture for every twin found on the small one.
  void learnTells(const cv::Mat &full, cv::Point2f origin, cv::Rect box, const edge_refine::Config &ec, bool masked_, const cv::Mat &mask)
  {
    tells.assign(twins.size(), Tell());
    cv::Mat img = dark ? cv::Mat(255 - full) : full.clone();
    if (masked_) img.setTo(0, mask == 0);
    edge_refine::Model m;
    if (!m.teach(img, origin, box, ec)) return;
    auto pts = m.candidates;
    std::vector<float> h;
    for (auto &q : pts)
    {
      if (dark) q.n = -q.n;
      h.push_back(stepAt(full, q.p.x + origin.x, q.p.y + origin.y, q.n.x, q.n.y));
    }
    if (h.empty()) return;
    std::nth_element(h.begin(), h.begin() + h.size() / 2, h.end()); step = h[h.size() / 2];
    // Distance to the outline: the edge points and, for the corners they leave out, the body's contour.
    const int pad = 64; const cv::Rect area(box.x - pad, box.y - pad, box.width + 2 * pad, box.height + 2 * pad);
    cv::Mat off(area.size(), CV_8U, cv::Scalar(255)), body, dist;
    cv::threshold(img(box), body, ec.foreground_threshold, 255, cv::THRESH_BINARY);
    std::vector<std::vector<cv::Point>> outline; cv::findContours(body, outline, cv::RETR_LIST, cv::CHAIN_APPROX_NONE);
    for (const auto &o : outline) if (o.size() > 40) for (const auto &q : o) off.at<uint8_t>(q.y + pad, q.x + pad) = 0;
    const cv::Point2f to(origin.x - area.x, origin.y - area.y);
    for (const auto &q : pts) { const cv::Point z(cvRound(q.p.x + to.x), cvRound(q.p.y + to.y)); if (cv::Rect(cv::Point(), area.size()).contains(z)) off.at<uint8_t>(z) = 0; }
    cv::distanceTransform(off, dist, cv::DIST_L2, 5);
    const auto far = [&](float x, float y) {
      const int u = cvRound(x + to.x), v = cvRound(y + to.y);
      return (u < 0 || v < 0 || u >= dist.cols || v >= dist.rows) ? (float)pad : dist.at<float>(v, u); };
    for (size_t i = 0; i < twins.size(); i++)
    {
      const Fit &t = twins[i];
      const float a = t.pose[2] * (float)(CV_PI / 180), c = std::cos(a), s = std::sin(a), mx = t.side ? -1.0f : 1.0f;
      const float tx = t.pose[0] * shrink, ty = t.pose[1] * shrink;
      Tell w;
      for (const auto &q : pts)
      {
        const float x = mx * q.p.x;                                               // where the twin puts it
        if (far(c * x - s * q.p.y + tx, s * x + c * q.p.y + ty) >= kTell) w.wrong.push_back(q);
        const float ux = q.p.x - tx, uy = q.p.y - ty;                             // which of its points the twin puts there
        if (far(mx * (c * ux + s * uy), -s * ux + c * uy) >= kTell) w.right.push_back(q);
      }
      for (auto *v : {&w.wrong, &w.right})
      {
        if ((int)v->size() < kTellLeast) { v->clear(); continue; }
        if ((int)v->size() > kTellPoints)
        { std::vector<edge_refine::Point> few; for (int k = 0; k < kTellPoints; k++) few.push_back((*v)[k * v->size() / kTellPoints]); v->swap(few); }
      }
      tells[i] = w;
    }
  }
  // Is f the right way round? If the full picture says it is one of the twins, turn it.
  void wayRound(const cv::Mat &scene, const cv::Mat &full, Fit &f) const
  {
    if (round) return;
    for (int again = 0; again < 2; again++)
    {
      int pick = -1, near = -1; float lead = kTellMargin, closer = 0;
      for (size_t i = 0; i < twins.size(); i++)
      {
        const Tell &w = tells[i];
        if (twins[i].quality < f.quality - kTellQuality) continue;
        const Fit g = undo(f, twins[i]);
        if (!allowed(g)) continue;
        if (w.wrong.empty() && w.right.empty())    // the same to within kTell
        {
          Fit e = g; refine(scene, e, 10); const float gain = e.quality - f.quality;
          if (gain > kTwinLead && gain > closer) { closer = gain; near = (int)i; }
          else if (std::fabs(gain) <= kTwinLead && f.side && !g.side && near < 0) near = (int)i;   // a tie: report the front
          continue;
        }
        const float d = present(full, g, w.right) - present(full, f, w.wrong) + (w.right.empty() ? 0.5f : 0) - (w.wrong.empty() ? 0.5f : 0);
        if (d > lead) { lead = d; pick = (int)i; }
      }
      if (pick < 0) pick = near;
      if (pick < 0) return;
      Fit g = undo(f, twins[pick]);
      refine(scene, g, 10);
      if (g.quality < 0.6f * f.quality) return;
      f = g;
    }
  }
  // f sits on the part the wrong way round: if it is one of the twins, the right
  // pose follows from it. f = right o twin, so right = f o twin^-1.
  bool untwin(const cv::Mat &scene, Fit &f) const
  {
    std::vector<const Fit *> order; for (const auto &t : twins) order.push_back(&t);
    std::stable_sort(order.begin(), order.end(), [&](const Fit *a, const Fit *b) { return std::fabs(a->quality - f.quality) < std::fabs(b->quality - f.quality); });
    int tries = 0;
    for (const Fit *t : order)
    {
      Fit g = undo(f, *t);
      if (!allowed(g)) continue;
      if (tries++ >= kTwinTries) break;
      refine(scene, g, 10);
      if (g.quality >= kGood) { f = g; return true; }
    }
    return false;
  }
};

LiteLocator::LiteLocator() {}
LiteLocator::~LiteLocator() {}
bool LiteLocator::available() { return true; }

bool LiteLocator::teach(const cv::Mat &gray, const cv::Mat &mask, cv::Point2f origin, const Options &opt, std::string &err)
{
  p.reset();
  if (gray.type() != CV_8UC1 || mask.type() != CV_8UC1 || gray.size() != mask.size()) { err = "bad template image or mask"; return false; }
  const char *hand = envcache::get("LITE_SHRINK");
  const cv::Rect part = cv::boundingRect(mask) & cv::Rect(0, 0, gray.cols, gray.rows);
  const int longSide = std::max(part.width, part.height), shortSide = std::min(part.width, part.height);
  if (hand ? atoi(hand) == kShrink : (longSide >= kShrinkPart && shortSide >= kShrinkSide))
  {
    const cv::Rect whole(0, 0, gray.cols / kShrink * kShrink, gray.rows / kShrink * kShrink);
    const cv::Mat small = sbmlite::boxDown(gray(whole), kShrink);
    cv::Mat m; cv::resize(mask(whole), m, small.size(), 0, 0, cv::INTER_NEAREST);
    const auto down = [](float v) { return (v + 0.5f) / kShrink - 0.5f; };
    if (teachAt(small, m, cv::Point2f(down(origin.x), down(origin.y)), opt, longSide < kFineCoarse ? 2 : 4, err))
    {
      p->shrink = kShrink;
      try
      {
        const cv::Rect inner(8, 8, gray.cols - 16, gray.rows - 16);
        const cv::Rect box = cv::Rect(p->box.x * kShrink, p->box.y * kShrink, p->box.width * kShrink, p->box.height * kShrink) & inner;
        sbmlite::AutoParams::Teach t; sbmlite::AutoParams::derive(gray, box, p->masked ? mask : cv::Mat(), sbmlite::Params::environment(), t, false);
        edge_refine::Config ec; ec.max_points = kEdgePoints; ec.foreground_threshold = t.foreground; ec.teach_grad = t.grad;
        ec.teach_straight = t.straight; ec.min_grad = t.minGrad; ec.teach_spacing = t.spacing;
        if (t.dark == p->dark) p->learnTells(gray, origin, box, ec, p->masked, mask);
      }
      catch (const std::exception &) {}
      if (p->step > 0) return true;
    }
    p.reset(); err.clear();      // too little of it left at that size: the whole picture, as before
  }
  return teachAt(gray, mask, origin, opt, 0, err);
}

// coarse: 0 = this is the full picture, the engine picks its own factor; else the factor to use on the small one.
bool LiteLocator::teachAt(const cv::Mat &gray, const cv::Mat &mask, cv::Point2f origin, const Options &opt, int coarse, std::string &err)
{
  const cv::Rect inner(8, 8, gray.cols - 16, gray.rows - 16);
  const cv::Rect tight = cv::boundingRect(mask) & inner;
  if (tight.width < 24 || tight.height < 24) { err = "the part region is empty or too small"; return false; }
  cv::Rect box = cv::Rect(tight.x - kBoxMargin, tight.y - kBoxMargin, tight.width + 2 * kBoxMargin, tight.height + 2 * kBoxMargin) & inner;
  std::lock_guard<std::mutex> lock(g_lite_mutex);
  set_axis_convention();
  try
  {
    std::unique_ptr<Impl> n(new Impl);
    n->opt = opt;
    sbmlite::Params hand = sbmlite::Params::environment();   // LITE_* stays a bench override
    // The engine's own default is 64. On 1220 real frames, clean and under cellophane, Perlin and grain, 64 and 96 found
    // no more than 48 and cost a quarter more: the coarse picture is 1/16, where a part's outline has few cells left.
    if (!envcache::get("LITE_FEATURES")) hand.features = 48;
    if (coarse) { if (!envcache::get("LITE_DOWN")) hand.down = coarse; if (!envcache::get("LITE_SMALL")) hand.small = 0; }
    sbmlite::AutoParams::Teach t;
    sbmlite::Params c;
    // Does the region CUT the part (a localization ROI, an exclude area), or just
    // say where it is? sbm-lite reads the part's polarity from the box border, and
    // a region that hugs the part leaves it no background to read: dark parts came
    // out "bright" and were then never found (ok29, ok222). And a sig360 silhouette
    // is often 10-20 px off, which would cut a wire along its length (ok77, ok27).
    // So the region is only handed on when it has work to do; otherwise a box
    // round the whole part is taught, whose largest connected body is the part.
    for (int grow = 0; ; grow++)
    {
      c = sbmlite::AutoParams::derive(gray, box, cv::Mat(), hand, t, false);
      cv::Mat body, lab, st, ce;
      cv::GaussianBlur(gray(box), body, cv::Size(5, 5), 1);
      body = t.dark ? cv::Mat(body < 255 - t.foreground) : cv::Mat(body > t.foreground);
      const int nl = cv::connectedComponentsWithStats(body, lab, st, ce);
      int big = 0;
      for (int i = 1; i < nl; i++) if (!big || st.at<int>(i, cv::CC_STAT_AREA) > st.at<int>(big, cv::CC_STAT_AREA)) big = i;
      if (!big) { err = "no part found inside the region"; return false; }
      const cv::Rect b(st.at<int>(big, 0), st.at<int>(big, 1), st.at<int>(big, 2), st.at<int>(big, 3));
      const bool touches = b.x <= 2 || b.y <= 2 || b.br().x >= box.width - 2 || b.br().y >= box.height - 2;
      const cv::Rect wider = cv::Rect(box.x - 40, box.y - 40, box.width + 80, box.height + 80) & inner;
      if (!opt.region_cuts && touches && grow < 4 && wider != box) { box = wider; continue; }
      n->masked = opt.region_cuts ||
                  (!opt.region_loose && cv::countNonZero((lab == big) & mask(box)) < kEncloses * st.at<int>(big, cv::CC_STAT_AREA));
      break;
    }
    const cv::Mat use = n->masked ? mask : cv::Mat();
    if (n->masked)
    {
      sbmlite::AutoParams::Teach tm; c = sbmlite::AutoParams::derive(gray, box, mask, hand, tm, false);
      if (tm.dark != t.dark) { err = "cannot tell part from background inside the localization region"; return false; }
      t = tm;
    }
    if (!envcache::get("LITE_STEP")) c.step = std::min(c.step, kMaxStepDeg);
    if (c.verifyCap < 0 && std::min(box.width, box.height) >= kSmallSide) c.verifyCap = kVerifyCap;
    if (!envcache::get("LITE_LSQ")) c.lsq = 1;
    if (!envcache::get("LITE_PLATEAU")) c.plateau = 1;
    if (!envcache::get("LITE_THREADS")) c.threads = std::max(1, std::min(2, cv::getNumThreads()));   // at most 2 threads   // the answer does not depend on it
    // Both sides come back and are compared here, on more points than the engine has.
    if (coarse && !envcache::get("LITE_SIDE_RULE")) c.sideRule = 2;
    c.autoParams = 2;     // values above as given; only the caliper teacher's settings are derived again
    c.maxResults = 1;     // further parts are picked up below, by the same check as the first
    c.sides = opt.face > 0 ? 1 : opt.face < 0 ? 2 : 3;
    c.angleCentre = opt.angle_centre;
    c.angleHalf = std::min(180.0f, std::max(0.0f, opt.angle_half));
    n->engine.teach(gray, box, origin, c, use);
    if (c.down >= kFineFrom)
    {
      sbmlite::Params f = c; f.down = c.down / 2;
      n->fine.reset(new sbmlite::Engine); n->fine->teach(gray, box, origin, f, use);
    }
    n->cfg = c; n->dark = t.dark; n->box = box;

    // Our own copy of the edge points, taught the way the engine teaches them.
    edge_refine::Config ec;
    ec.max_points = kEdgePoints; ec.foreground_threshold = t.foreground; ec.teach_grad = t.grad;
    ec.teach_straight = t.straight; ec.min_grad = t.minGrad; ec.teach_spacing = t.spacing;
    cv::Mat img = t.dark ? cv::Mat(255 - gray) : gray.clone();   // never in place: gray is the caller's
    if (n->masked) img.setTo(0, mask == 0);
    if (!n->edge[0].teach(img, origin, box, ec)) { err = "too few edge points for the final check"; return false; }
    if (t.dark) for (auto &q : n->edge[0].points) q.n = -q.n;
    // Points on the mask's border are not edges of the picture; measuring them there drops them.
    edge_refine::Config sc = ec; sc.half = kPolishHalf;
    if (n->edge[0].snap(gray, origin, sc) < 12) { err = "too few edge points for the final check"; return false; }
    const double mirror[4] = {-1, 0, 0, 1};    // sbm-lite's mirror at axis 0
    n->edge[1] = n->edge[0].transformed(mirror);
    n->check = ec;
    double rr = 0; std::vector<float> g;
    cv::Mat bl, gx, gy; cv::GaussianBlur(gray, bl, cv::Size(5, 5), 1);
    cv::Sobel(bl, gx, CV_32F, 1, 0, 3, 1.0 / 8); cv::Sobel(bl, gy, CV_32F, 0, 1, 3, 1.0 / 8);
    const auto &pts = n->edge[0].points;
    for (size_t i = 0; i < pts.size(); i++)
    {
      rr += pts[i].p.dot(pts[i].p); n->reach = std::max(n->reach, (float)cv::norm(pts[i].p));
      const int x = cvRound(pts[i].p.x + origin.x), y = cvRound(pts[i].p.y + origin.y);
      if (x >= 0 && y >= 0 && x < gray.cols && y < gray.rows) g.push_back(std::hypot(gx.at<float>(y, x), gy.at<float>(y, x)));
      if ((int)i < kSearchPoints) n->sparse.push_back((int)i);   // farthest-point order: the first ones span the part
    }
    n->radius = (float)std::max(20.0, std::sqrt(rr / pts.size()));
    if (!g.empty()) { std::nth_element(g.begin(), g.begin() + g.size() / 2, g.end()); n->strength = g[g.size() / 2]; }
    n->learnTwins(gray, origin, coarse > 0);
    p.swap(n);
    return true;
  }
  catch (const std::exception &e) { err = e.what(); return false; }
}

bool LiteLocator::locate(const cv::Mat &full, std::vector<Pose> &out, std::string &err) const
{
  out.clear();
  if (!p) { err = "not taught"; return false; }
  std::lock_guard<std::mutex> lock(g_lite_mutex);
  try
  {
    // The coarse stage drops the right/bottom rows that do not fill a block; pad
    // so a part touching that border is still searched.
    cv::Mat scene = full;
    if (p->shrink > 1)
    {
      // Whole output rows per band, so the bands do not show in the result; the buffer is kept.
      const int k = p->shrink, rows = full.rows / k, cols = full.cols / k;
      const cv::Mat src = full(cv::Rect(0, 0, cols * k, rows * k));
      const sbmlite::X86Kernels *kx = k == 4 ? sbmlite::x86Kernels() : nullptr;
      const int bands = std::min(2, std::max(1, cv::getNumThreads()));
      if (kx && bands > 1 && rows >= 64)
      {
        p->small.create(rows, cols, CV_8U);
        cv::parallel_for_(cv::Range(0, bands), [&](const cv::Range &part) {
          for (int i = part.start; i < part.end; i++)
          {
            const int a = rows * i / bands, b = rows * (i + 1) / bands;
            cv::Mat o = p->small.rowRange(a, b);
            sbmlite::box4X86(src.rowRange(a * k, b * k), o, *kx);
          }
        }, bands);
      }
      else p->small = sbmlite::boxDown(src, k);
      scene = p->small;
    }
    cv::Mat f = scene;
    const int block = 4 * p->cfg.down, pr = (block - scene.cols % block) % block, pb = (block - scene.rows % block) % block;
    if (pr || pb)   // into a buffer that is kept: fresh pages for 5 MB cost more than the copy (locate holds g_lite_mutex)
    { cv::copyMakeBorder(scene, p->padded, 0, pb, 0, pr, cv::BORDER_REPLICATE); f = p->padded; }
    typedef Impl::Fit Fit;
    Impl::EdgeMap map;
    auto fitOf = [&](const sbmlite::Pose &a) {
      Fit t; t.side = a.flip ? 1 : 0; t.pose = cv::Vec3f(a.x, a.y, a.deg - (a.flip ? 180.0f : 0.0f)); p->measure(scene, t); return t; };
    // Both the first answer and every rival go through the same check. The engine
    // ranks by an 8 px block cost and refines within 16 px; what it reports can be
    // 20 px off with a cost no different from a good one, so it is not believed.

    std::vector<Fit> found;
    const float apart = std::max(12.0f, 0.5f * p->radius);
    auto anyGood = [&] { for (const auto &g : found) if (p->good(g)) return true; return false; };
    auto consider = [&](const sbmlite::Result &r) {
    float bestCoarse = 0; for (const auto &a : r.candidates) bestCoarse = std::max(bestCoarse, a.score);
    auto sameAnswer = [&](const Fit &a, const Fit &b) { return a.side == b.side &&
      std::hypot(a.pose[0] - b.pose[0], a.pose[1] - b.pose[1]) < apart && std::fabs(wrap180(a.pose[2] - b.pose[2])) < kSameDeg; };
    auto keep = [&](const Fit &t) {
      for (auto &g : found) if (std::hypot(g.pose[0] - t.pose[0], g.pose[1] - t.pose[1]) < apart)
      { if (t.quality > g.quality + 0.01f) g = t; return; }
      if (t.quality >= kMin) found.push_back(t); };
    // One map for everything this will look at; growing it means building it again.
    cv::Rect want;
    for (const auto &a : r.candidates) if (a.score >= kRivalShare * bestCoarse)
    { Fit t; t.pose = cv::Vec3f(a.x, a.y, 0); want |= p->around(t); }
    auto look = [&](const Fit &t, int starts) { p->build(scene, map, want | p->around(t)); return p->lookNear(scene, map, t, starts); };
    Fit first; bool haveFirst = !r.poses.empty();
    if (haveFirst)
    {
      first = fitOf(r.poses[0]);
      if (!r.other.empty() && r.other[0].flip >= 0) { const Fit o = fitOf(r.other[0]); if (o.quality > first.quality) first = o; }
      if (first.quality < kGood) p->refine(scene, first, 12);
      if (!p->good(first))
      {
        Fit e = first;
        if (p->stretch(scene, e) && (e.settled || p->sure(e)))
        {
          first = e;   // it is here; when it is not off size after all, the rigid fit places it better
          Fit g = e; g.quality = 0; p->refine(scene, g, 10);
          if (g.quality >= kGood) first = g;
        }
        else if (first.quality >= kTwinQuality) p->untwin(scene, first);
      }
      if (p->good(first)) { found.push_back(first); haveFirst = false; }
    }
    // The first answer does not check out. Most often it is the wrong way round
    // (other face, or 180 deg), and searching harder round it is wasted: LOOK round
    // every candidate first, then refine them in order of how close their edges lie.
    if (!anyGood())
    {
      struct Item { Fit t; std::vector<Impl::Start> at; bool twinned = false; };
      std::vector<Item> pool; std::vector<Fit> ended;
      if (haveFirst) ended.push_back(first);
      auto add = [&](const Fit &t) {
        for (const auto &i : pool) if (sameAnswer(i.t, t)) return;
        pool.push_back({t, look(t, kStarts)}); };
      if (haveFirst) add(first);
      size_t next = 0, done = 0;
      for (float share : {kRivalShare, kDesperateShare})     // the less similar ones only when these fail
      {
        for (; next < r.candidates.size() && (int)pool.size() <= kDesperate; next++)
        {
          const auto &a = r.candidates[next];
          if (a.score < share * bestCoarse) break;
          Fit t; t.side = a.flip ? 1 : 0; t.pose = cv::Vec3f(a.x, a.y, a.deg - (a.flip ? 180.0f : 0.0f));
          add(t);
        }
        std::sort(pool.begin() + done, pool.end(), [](const Item &a, const Item &b) { return a.at[0].cost < b.at[0].cost; });
        bool good = false;
        for (int k = 0; k < kStarts && !good; k++)           // everyone's best start, then everyone's second, ...
        {
          for (size_t i = done; i < pool.size() && !good; i++)
            if (k < (int)pool[i].at.size())
            {
              // Refined already from this near by, and it was no good: the same answer again.
              if (std::any_of(ended.begin(), ended.end(), [&](const Fit &e) { return e.side == pool[i].t.side && p->apart(e.pose, pool[i].at[k].p) < kSearchStep; })) continue;
              ended.push_back(p->tryStart(scene, pool[i].t, pool[i].at[k])); 
              Fit &t = pool[i].t; good = p->good(t);
              if (!good && !pool[i].twinned && t.quality >= kTwinQuality) { pool[i].twinned = true; good = p->untwin(scene, t); }
            }
          if (k || good) continue;
          // None fits as it is. Stretch all of them, so that they compete on equal terms.
          float top = 0;
          for (size_t i = done; i < pool.size(); i++)
          {
            Fit e = pool[i].t; if (e.quality < kTwinQuality) e.pose = pool[i].at[0].p;
            if (p->stretch(scene, e)) pool[i].t = e;
            top = std::max(top, pool[i].t.quality);
          }
          good = top >= kGood;
        }
        done = pool.size();
        if (good) break;
      }
      std::stable_sort(pool.begin(), pool.end(), [](const Item &a, const Item &b) { return a.t.quality > b.t.quality; });
      for (const auto &i : pool) keep(i.t);
    }
    if (!anyGood()) return;
    // Something checks out; whatever looks nearly as good is still measured against it.
    int tried = 0;
    for (const auto &a : r.candidates)           // coarse score, best first
    {
      if (a.score < kRivalShare * bestCoarse || tried >= kRivals * std::max(1, p->opt.max_results)) break;
      Fit t; t.side = a.flip ? 1 : 0; t.pose = cv::Vec3f(a.x, a.y, a.deg - (a.flip ? 180.0f : 0.0f));
      int at = -1; bool same = false;
      for (size_t i = 0; i < found.size(); i++)
        if (std::hypot(found[i].pose[0] - t.pose[0], found[i].pose[1] - t.pose[1]) < apart)
        { at = (int)i; same = found[i].side == t.side && std::fabs(wrap180(found[i].pose[2] - t.pose[2])) < kSameDeg; break; }
      if (same) continue;
      // On the small picture the way round is settled below, from the full one.
      // Nothing to learn from the other ways round of a ring, or when this one is clearly better than they can be.
      if (at >= 0 && (p->shrink > 1 || p->round || found[at].quality >= p->confusable + kSure)) continue;
      if (at < 0 && (int)found.size() >= p->opt.max_results) continue;
      tried++;
      // A coarse candidate is up to a block and half a step off: always search. It
      // has to look at least about as good as the pose it competes with.
      const auto near = look(t, 1);
      float limit = 1e9f;
      for (const auto &g : found) if (p->good(g)) limit = std::min(limit, (p->build(scene, map, g), p->mapCost(map, g)) + kCostSlack);
      if (near[0].cost <= limit) { p->tryStart(scene, t, near[0]); keep(t); }
    }
    };
    consider(p->engine.locate(f));
    if (!anyGood() && p->fine) consider(p->fine->locate(f));
    if (p->shrink > 1) for (auto &t : found) if (t.quality >= kMin) p->wayRound(scene, full, t);
    std::stable_sort(found.begin(), found.end(), [](const Fit &a, const Fit &b) { return a.quality > b.quality; });
    for (const auto &t : found)
    {
      if (t.quality < kMin || t.used < kMinShare * p->edge[t.side].points.size()) continue;
      if ((int)out.size() >= p->opt.max_results) break;
      bool dup = false;
      for (const auto &o : out) dup |= std::hypot((o.x + 0.5f) / p->shrink - 0.5f - t.pose[0], (o.y + 0.5f) / p->shrink - 0.5f - t.pose[1]) < apart;
      if (dup) continue;
      Pose o;
      o.x = (t.pose[0] + 0.5f) * p->shrink - 0.5f; o.y = (t.pose[1] + 0.5f) * p->shrink - 0.5f; o.flip = t.side != 0;
      o.deg = wrap180(t.pose[2] + (t.side ? 180.0f : 0.0f));
      o.npts = (int)p->edge[t.side].points.size(); o.ninliers = t.used; o.residual = t.residual * p->shrink;
      o.score = 100.0f * t.used / o.npts;
      out.push_back(o);
    }
    return true;
  }
  catch (const std::exception &e) { err = e.what(); return false; }
}

std::string LiteLocator::describe() const
{
  if (!p) return "not taught";
  char b[240]; int same = 0;
  for (size_t i = 0; i < p->tells.size(); i++) same += p->twins[i].quality >= kGood && p->tells[i].wrong.empty() && p->tells[i].right.empty();
  std::snprintf(b, sizeof b, "%s part%s, picture 1/%d%s, down %d, step %.1f, sides %d, angle %.1f+-%.1f, max %d, twin %.2f%s, %d check points",
                p->dark ? "dark" : "bright", p->masked ? " (region cuts it)" : "", p->shrink, same ? " (symmetric)" : "", p->cfg.down, p->cfg.step, p->cfg.sides, p->cfg.angleCentre, p->cfg.angleHalf,
                p->opt.max_results, p->confusable, p->round ? " round" : "", (int)p->edge[0].points.size());
  return b;
}
