#ifndef SCALE_CHECK_H
#define SCALE_CHECK_H

// Measure one back-lit gauge of known size, to test the machine's scale.
//
// A lens calibration cannot test itself: a wrong chessboard square size scales
// every millimetre by the same factor and leaves the RMS exactly as good. Only
// an object whose size is known from somewhere else can show it.

#include <opencv2/core.hpp>
#include <string>
#include "LensCalib.h"

enum class GaugeShape
{
  CIRCLE, // disc, pin or ring seen end-on: outer diameter
  WIDTH   // block or pin seen from the side: distance between its two long sides
};

struct ScaleCheckResult
{
  bool ok = false;
  std::string why;       // stable code when !ok: no_calibration, no_image, no_object,
                         // several_objects, too_small, not_round, not_parallel
  double size_mm = 0;
  double spread_mm = 0;  // RMS distance of the outline from the fitted circle / lines
  double tilt_deg = 0;   // WIDTH: angle between the two sides
  double cx_px = 0, cy_px = 0;
  int points = 0;
};

// `img` is the whole sensor frame (no crop): the lens model is in sensor pixels.
ScaleCheckResult scale_check(const cv::Mat &img, const LensCalibResult &cal, GaugeShape shape);

#endif
