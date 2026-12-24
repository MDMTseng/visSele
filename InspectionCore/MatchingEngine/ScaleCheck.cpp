#include "ScaleCheck.h"
#include <opencv2/imgproc.hpp>
#include <algorithm>
#include <cmath>
#include <vector>

using cv::Point2d;
using std::vector;

static ScaleCheckResult fail(const char *why)
{
  ScaleCheckResult r;
  r.why = why;
  return r;
}

static double median_of(vector<double> v)
{
  std::nth_element(v.begin(), v.begin() + v.size() / 2, v.end());
  return v[v.size() / 2];
}

static double sample(const cv::Mat &g, double x, double y)
{
  const int ix = (int)std::floor(x), iy = (int)std::floor(y);
  if (ix < 0 || iy < 0 || ix + 1 >= g.cols || iy + 1 >= g.rows) return -1;
  const double fx = x - ix, fy = y - iy;
  const uchar *a = g.ptr<uchar>(iy) + ix, *b = g.ptr<uchar>(iy + 1) + ix;
  return (a[0] * (1 - fx) + a[1] * fx) * (1 - fy) + (b[0] * (1 - fx) + b[1] * fx) * fy;
}

// Where the outline crosses halfway between the light and the dark beside it,
// along the outline's own normal. The contour itself is whole pixels.
static vector<Point2d> refine(const cv::Mat &g, const vector<cv::Point> &c)
{
  const int n = (int)c.size(), k = 7, reach = 8;
  vector<Point2d> out;
  out.reserve(n);
  for (int i = 0; i < n; i++)
  {
    Point2d t = Point2d(c[(i + k) % n]) - Point2d(c[(i + n - k) % n]);
    const double L = std::hypot(t.x, t.y);
    if (L < k) continue; // doubling back on itself: a spike, not an edge
    const Point2d nrm(-t.y / L, t.x / L);
    double v[4 * reach + 1];
    bool in = true;
    for (int s = 0; s <= 4 * reach && in; s++)
    {
      const double d = s * 0.5 - reach;
      v[s] = sample(g, c[i].x + nrm.x * d, c[i].y + nrm.y * d);
      in = v[s] >= 0;
    }
    if (!in) continue;
    const int m = 4 * reach;
    const double lo = (v[0] + v[1] + v[2]) / 3, hi = (v[m] + v[m - 1] + v[m - 2]) / 3;
    if (std::fabs(hi - lo) < 30) continue;
    const double half = (lo + hi) / 2;
    int hit = -1, hits = 0;
    for (int s = 0; s < m; s++)
      if ((v[s] < half) != (v[s + 1] < half)) { hit = s; hits++; }
    if (hits != 1) continue; // dust or a neighbouring edge inside the reach
    const double d = (hit + (half - v[hit]) / (v[hit + 1] - v[hit])) * 0.5 - reach;
    out.push_back(Point2d(c[i].x + nrm.x * d, c[i].y + nrm.y * d));
  }
  return out;
}

static bool fit_circle(const vector<Point2d> &p, Point2d &c, double &r)
{
  // Kasa on centred points; the outline covers the whole turn, so its known
  // bias on short arcs does not apply.
  Point2d m(0, 0);
  for (auto &q : p) m += q;
  m *= 1.0 / p.size();
  cv::Matx33d A = cv::Matx33d::zeros();
  cv::Vec3d b(0, 0, 0);
  for (auto &q : p)
  {
    const cv::Vec3d row(q.x - m.x, q.y - m.y, 1);
    const double z = row[0] * row[0] + row[1] * row[1];
    A += row * row.t();
    b += row * z;
  }
  cv::Vec3d s;
  if (!cv::solve(A, b, s, cv::DECOMP_SVD)) return false;
  c = Point2d(s[0] / 2 + m.x, s[1] / 2 + m.y);
  const double rr = s[2] + s[0] * s[0] / 4 + s[1] * s[1] / 4;
  if (!(rr > 0)) return false;
  r = std::sqrt(rr);
  return true;
}

struct Line { Point2d p, d; double rms = 0; int n = 0; };

static Line fit_line(const vector<Point2d> &p)
{
  Line l;
  l.n = (int)p.size();
  for (auto &q : p) l.p += q;
  l.p *= 1.0 / p.size();
  double xx = 0, xy = 0, yy = 0;
  for (auto &q : p)
  {
    const Point2d e = q - l.p;
    xx += e.x * e.x; xy += e.x * e.y; yy += e.y * e.y;
  }
  const double a = 0.5 * std::atan2(2 * xy, xx - yy);
  l.d = Point2d(std::cos(a), std::sin(a));
  double s = 0;
  for (auto &q : p) { const double e = (q - l.p).cross(l.d); s += e * e; }
  l.rms = std::sqrt(s / p.size());
  return l;
}

// Drop what sits clearly off the fit (dust, a burr), refit, up to three times.
template <class Fit, class Dist>
static void robust(vector<Point2d> &p, Fit fit, Dist dist)
{
  for (int it = 0; it < 3; it++)
  {
    fit(p);
    vector<double> e;
    for (auto &q : p) e.push_back(std::fabs(dist(q)));
    const double lim = std::max(4 * 1.4826 * median_of(e), 1e-4);
    vector<Point2d> keep;
    for (size_t i = 0; i < p.size(); i++) if (e[i] <= lim) keep.push_back(p[i]);
    if (keep.size() == p.size() || keep.size() < p.size() / 2) break;
    p.swap(keep);
  }
  fit(p);
}

ScaleCheckResult scale_check(const cv::Mat &src, const LensCalibResult &cal, GaugeShape shape)
{
  // Pixels become millimetres through tele.m; a pinhole calibration has no scale
  // at an unknown distance.
  if (!cal.ok || cal.model != LensModel::TELECENTRIC || !(cal.tele.m > 0)) return fail("no_calibration");
  if (src.empty() || src.depth() != CV_8U) return fail("no_image");
  cv::Mat g;
  if (src.channels() == 1) g = src;
  else cv::cvtColor(src, g, src.channels() == 4 ? cv::COLOR_BGRA2GRAY : cv::COLOR_BGR2GRAY);

  cv::Mat small, bin;
  cv::GaussianBlur(g, small, cv::Size(5, 5), 0);
  cv::threshold(small, bin, 0, 255, cv::THRESH_BINARY_INV | cv::THRESH_OTSU);
  // Otsu always splits: on an empty light it splits the noise.
  if (std::fabs(cv::mean(small, bin)[0] - cv::mean(small, ~bin)[0]) < 40) return fail("no_object");
  vector<vector<cv::Point>> cs;
  cv::findContours(bin, cs, cv::RETR_EXTERNAL, cv::CHAIN_APPROX_NONE);

  // The gauge is the one large dark thing wholly inside the frame. Vignetted
  // corners and a holder touch the border, so those are not candidates.
  int best = -1;
  double a1 = 0, a2 = 0;
  for (int i = 0; i < (int)cs.size(); i++)
  {
    const cv::Rect b = cv::boundingRect(cs[i]);
    if (b.x <= 2 || b.y <= 2 || b.br().x >= g.cols - 2 || b.br().y >= g.rows - 2) continue;
    const double a = cv::contourArea(cs[i]);
    if (a > a1) { a2 = a1; a1 = a; best = i; }
    else if (a > a2) a2 = a;
  }
  if (best < 0 || a1 < 500) return fail("no_object");
  if (a2 > 0.25 * a1) return fail("several_objects");

  vector<Point2d> px = refine(g, cs[best]);
  if (px.size() < 100) return fail("too_small");

  ScaleCheckResult r;
  vector<double> uv, un;
  for (auto &q : px)
  {
    uv.push_back(q.x); uv.push_back(q.y);
    r.cx_px += q.x / px.size(); r.cy_px += q.y / px.size();
  }
  un.resize(uv.size());
  lens_undistort_points(cal, uv.data(), (int)px.size(), un.data());
  vector<Point2d> mm;
  for (size_t i = 0; i < px.size(); i++)
    mm.push_back(Point2d(un[2 * i] / cal.tele.m, un[2 * i + 1] / cal.tele.m));

  if (shape == GaugeShape::CIRCLE)
  {
    Point2d c; double R = 0; bool good = true;
    const size_t before = mm.size();
    robust(mm, [&](const vector<Point2d> &p) { good = fit_circle(p, c, R) && good; },
               [&](const Point2d &q) { return std::hypot(q.x - c.x, q.y - c.y) - R; });
    if (!good) return fail("not_round");
    double s = 0;
    for (auto &q : mm) { const double e = std::hypot(q.x - c.x, q.y - c.y) - R; s += e * e; }
    r.spread_mm = std::sqrt(s / mm.size());
    // A square or an oval also has a best circle; it must not pass as one.
    if (r.spread_mm > 0.01 * R || mm.size() < 0.8 * before) return fail("not_round");
    r.size_mm = 2 * R;
    r.points = (int)mm.size();
  }
  else
  {
    vector<cv::Point2f> f;
    for (auto &q : mm) f.push_back(cv::Point2f((float)q.x, (float)q.y));
    const cv::RotatedRect box = cv::minAreaRect(f);
    double ang = box.angle * CV_PI / 180, len = box.size.width, wid = box.size.height;
    if (wid > len) { std::swap(len, wid); ang += CV_PI / 2; }
    if (!(wid > 0)) return fail("not_parallel");
    const Point2d u(std::cos(ang), std::sin(ang)), v(-u.y, u.x), c(box.center.x, box.center.y);
    // The middle 60% of each long side: corners are rounded and ends are not
    // what is being measured.
    vector<Point2d> side[2];
    for (auto &q : mm)
    {
      const Point2d e = q - c;
      if (std::fabs(e.dot(u)) > 0.3 * len) continue;
      const double h = e.dot(v);
      if (std::fabs(h) > 0.35 * wid) side[h > 0].push_back(q);
    }
    if (side[0].size() < 30 || side[1].size() < 30) return fail("not_parallel");
    Line l[2];
    for (int i = 0; i < 2; i++)
      robust(side[i], [&](const vector<Point2d> &p) { l[i] = fit_line(p); },
                      [&](const Point2d &q) { return (q - l[i].p).cross(l[i].d); });
    double t = std::fabs(std::asin(std::min(1.0, std::max(-1.0, l[0].d.cross(l[1].d)))));
    r.tilt_deg = t * 180 / CV_PI;
    r.spread_mm = std::max(l[0].rms, l[1].rms);
    if (r.tilt_deg > 1.0 || r.spread_mm > 0.01 * wid) return fail("not_parallel");
    Point2d d = l[0].d;
    if (d.dot(l[1].d) < 0) d -= l[1].d; else d += l[1].d;
    d *= 1 / std::hypot(d.x, d.y);
    // Both sides are read at the same place along the part, so a small taper
    // does not depend on where each side's points happened to average.
    double w = 0;
    for (int i = 0; i < 2; i++)
    {
      const Point2d nrm(-d.y, d.x);
      const double along = (c - l[i].p).dot(d) / l[i].d.dot(d);
      const Point2d at = l[i].p + l[i].d * along;
      w += (i ? 1 : -1) * (at - c).dot(nrm);
    }
    r.size_mm = std::fabs(w);
    r.points = l[0].n + l[1].n;
  }
  r.ok = true;
  return r;
}
