// scale_check on drawn gauges of known size. Exits non-zero on a failure.
#include "ScaleCheck.h"
#include <opencv2/imgproc.hpp>
#include <cmath>
#include <cstdio>

static const int W = 2448, H = 2048, SS = 8;
static int bad = 0;

static LensCalibResult cal(double k1)
{
  LensCalibResult c;
  c.ok = true; c.model = LensModel::TELECENTRIC;
  c.tele.m = 72.237; c.tele.u0 = 1259.5; c.tele.v0 = 1055.1; c.tele.k1 = k1;
  return c;
}

// inside(x_mm, y_mm) in ideal millimetres from the principal point; the picture
// is drawn through the same lens model the check undoes.
template <class F> static cv::Mat draw(const LensCalibResult &c, F inside, double blur, double noise)
{
  cv::Mat g(H, W, CV_32F);
  for (int y = 0; y < H; y++)
  {
    std::vector<double> uv, un;
    for (int x = 0; x < W; x++) for (int s = 0; s < SS; s++)
    { uv.push_back(x + (s + 0.5) / SS - 0.5); uv.push_back(y + ((s * 3) % SS + 0.5) / SS - 0.5); }
    un.resize(uv.size());
    lens_undistort_points(c, uv.data(), (int)uv.size() / 2, un.data());
    for (int x = 0; x < W; x++)
    {
      int n = 0;
      for (int s = 0; s < SS; s++)
      {
        const int i = 2 * (x * SS + s);
        n += inside((un[i] - c.tele.u0) / c.tele.m, (un[i + 1] - c.tele.v0) / c.tele.m);
      }
      g.at<float>(y, x) = 220 - 190.f * n / SS;
    }
  }
  if (blur > 0) cv::GaussianBlur(g, g, cv::Size(), blur);
  if (noise > 0) { cv::Mat r(H, W, CV_32F); cv::theRNG().state = 7; cv::randn(r, 0, noise); g += r; }
  cv::Mat o; g.convertTo(o, CV_8U); return o;
}

static void size(const char *what, const ScaleCheckResult &r, double want, double tol)
{
  const bool ok = r.ok && std::fabs(r.size_mm - want) <= tol;
  printf("%s %-34s want %.4f got %.5f  err %+.5f  spread %.5f  %s\n", ok ? "PASS" : "FAIL",
         what, want, r.size_mm, r.size_mm - want, r.spread_mm, r.why.c_str());
  bad += !ok;
}
static void refuse(const char *what, const ScaleCheckResult &r, const char *why)
{
  const bool ok = !r.ok && r.why == why;
  printf("%s %-34s want refusal %s, got ok=%d %s (%.4f)\n", ok ? "PASS" : "FAIL", what, why,
         r.ok, r.why.c_str(), r.size_mm);
  bad += !ok;
}

int main()
{
  auto disc = [](double x0, double y0, double d) {
    return [=](double x, double y) { return std::hypot(x - x0, y - y0) < d / 2; }; };
  auto block = [](double x0, double y0, double w, double l, double deg) {
    const double a = deg * CV_PI / 180;
    return [=](double x, double y) {
      const double u = (x - x0) * cos(a) + (y - y0) * sin(a), v = -(x - x0) * sin(a) + (y - y0) * cos(a);
      return std::fabs(u) < l / 2 && std::fabs(v) < w / 2; }; };
  const auto C = GaugeShape::CIRCLE, L = GaugeShape::WIDTH;
  const LensCalibResult c0 = cal(0), c1 = cal(2e-5);

  size("disc 10", scale_check(draw(c0, disc(0.3, -0.2, 10), 1.2, 2), c0, C), 10, 0.001);
  size("disc 3, blurred", scale_check(draw(c0, disc(4, 3, 3), 2.5, 3), c0, C), 3, 0.002);
  size("disc 20, distorted lens", scale_check(draw(c1, disc(2, -1, 20), 1.2, 2), c1, C), 20, 0.001);
  size("block 5 at 0", scale_check(draw(c0, block(1, 1, 5, 18, 0), 1.2, 2), c0, L), 5, 0.001);
  size("block 5 at 33", scale_check(draw(c0, block(-1, 2, 5, 18, 33), 1.2, 2), c0, L), 5, 0.001);
  size("block 12 at 91, distorted", scale_check(draw(c1, block(0, 0, 12, 20, 91), 1.2, 2), c1, L), 12, 0.001);
  { auto a = disc(0, 0, 10), b = disc(5.02, 0, 0.3);
    size("disc 10 with dust on the edge", scale_check(draw(c0, [=](double x, double y) { return a(x, y) || b(x, y); }, 1.2, 2), c0, C), 10, 0.002); }
  { LensCalibResult w = c0; w.tele.m *= 1.03;
    size("3% wrong calibration shows", scale_check(draw(c0, disc(0, 0, 10), 1.2, 2), w, C), 10 / 1.03, 0.001); }

  refuse("block read as a circle", scale_check(draw(c0, block(0, 0, 8, 8, 20), 1.2, 2), c0, C), "not_round");
  refuse("disc read as a width", scale_check(draw(c0, disc(0, 0, 10), 1.2, 2), c0, L), "not_parallel");
  refuse("wedge read as a width", scale_check(draw(c0, [](double x, double y) { return std::fabs(x) < 9 && std::fabs(y) < 3 + x * 0.05; }, 1.2, 2), c0, L), "not_parallel");
  { auto a = disc(-6, 0, 8), b = disc(6, 0, 7);
    refuse("two parts", scale_check(draw(c0, [=](double x, double y) { return a(x, y) || b(x, y); }, 1.2, 2), c0, C), "several_objects"); }
  refuse("empty light", scale_check(draw(c0, [](double, double) { return false; }, 0, 2), c0, C), "no_object");
  refuse("empty light, heavy noise", scale_check(draw(c0, [](double, double) { return false; }, 0, 25), c0, C), "no_object");
  refuse("part over the border", scale_check(draw(c0, disc(16, 0, 10), 1.2, 2), c0, C), "no_object");
  refuse("no picture", scale_check(cv::Mat(), c0, C), "no_image");
  refuse("not calibrated", scale_check(draw(c0, disc(0, 0, 10), 0, 0), LensCalibResult(), C), "no_calibration");
  printf(bad ? "%d FAILED\n" : "all passed\n", bad);
  return bad != 0;
}
