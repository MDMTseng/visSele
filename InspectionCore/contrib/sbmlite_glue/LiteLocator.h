#pragma once
// sbm-lite (contrib/licheerv-vision, locpx/) as an alternative shape locator.
//
// Everything of sbm-lite stays behind this header: its include directory carries
// Arduino shims and names like probe.h that must not leak into the core.
//
// Conventions here are the ones sbm::ShapeMatcher reports in, so the caller can
// treat a Pose exactly like a match of the old locator:
//   front: scene = R(deg) * p + (x,y)
//   flip : scene = R(deg) * diag(1,-1) * p + (x,y)
// p = template px relative to the taught origin, y down, deg = raw rotation
// (before the def's angle offset is applied).
#include <opencv2/core.hpp>
#include <memory>
#include <string>
#include <vector>

class LiteLocator
{
public:
  struct Pose
  {
    float x = 0, y = 0, deg = 0;
    bool  flip = false;
    // Measured by this class on the FINAL pose, not taken from the search: the
    // share of the part's edge points that have an edge nearby (0..100), how
    // many there were, and their mean distance in px. The search's own cost
    // cannot tell a pose that is 10 px off from a good one (2026-12-21).
    float score = 0;
    int   npts = 0, ninliers = 0;
    float residual = -1;
  };
  struct Options
  {
    int   face = 0;                          // def matching_face: 0 both, >0 front, <0 back
    float angle_centre = 0, angle_half = 180; // raw rotation window, deg
    int   max_results = 5;
    bool  region_loose = false;              // the mask is a sig360 silhouette: roughly round the part, never a cut
    bool  region_cuts = false;               // the mask is a chosen part OF the part (ROI / exclude areas)
  };

  static bool available();                   // false: built without the submodule

  LiteLocator();
  ~LiteLocator();
  // gray: the reference picture (CV_8UC1). mask: where the part is (same size, 255 = part).
  bool teach(const cv::Mat &gray, const cv::Mat &mask, cv::Point2f origin, const Options &opt, std::string &err);
  bool locate(const cv::Mat &scene, std::vector<Pose> &out, std::string &err) const;
  std::string describe() const;

private:
  struct Impl;
  bool teachAt(const cv::Mat &gray, const cv::Mat &mask, cv::Point2f origin, const Options &opt, int coarse, std::string &err);
  std::unique_ptr<Impl> p;
};
