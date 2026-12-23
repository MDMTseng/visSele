#include <set>
#include "FeatureManager_sig360_circle_line.h"
#include "Caliper.h"
#include "JudgeCALC.h"
#include "LabelingCV.h"
#include "MEPhase.h"

#include "SearchPointCV.h"
#include "logctrl.h"
#include <opencv2/imgproc.hpp>
#if CV_VERSION_MAJOR >= 5
// OpenCV 5 moved getRotationMatrix2D / boundingRect into the geometry module.
#include <opencv2/geometry/2d.hpp>
#endif
LOG_MODULE("match.sig360");
#include <stdexcept>
#include <common_lib.h>
#include <algorithm>
#include <cmath>
#include <limits>
#include <chrono>
#include <MatchingCore.h>
#include <stdio.h>
#include "CvBridge.h"
#include <opencv2/imgproc.hpp>
#include <opencv2/imgcodecs.hpp>
#include "polyfit.h"
#include <opencv2/core/utils/filesystem.hpp>
#include "LiteLocator.h"
#include <mutex>
#include "shape_matcher.h"   // sbm::ShapeMatcher / extractFeatures (line2Dup + ROI refine)


void acvXY_pts_smooth(vector<ContourFetch::ptInfo> &from, vector<ContourFetch::ptInfo> &to, int sideW = 2)
{
  acv_XY CSum = {0};
  to.resize(0);
  for (int i = 0; i < sideW - 1; i++)
  {
    CSum = acvVecAdd(CSum, from[i].pt);
  }
  int width = 2 * sideW + 1;

  // for(int i=0;i<from.size();i++)
  // {
  //   int divC=
  //   CSum=acvVecSub(acvVecAdd(CSum,),);
  //   to.push_back(acvVecMult(CSum,1.0/width));
  // }
}

void acvXY_pts_smooth(vector<acv_XY> &from, vector<acv_XY> &to)
{
  to.resize(from.size());
  to[0] = from[0];
  to[from.size() - 1] = from[from.size() - 1];
  for (int i = 1; i < from.size() - 1; i++)
  {
    to[i].x = (from[i - 1].x + from[i].x + from[i + 1].x) / 3;
    to[i].y = (from[i - 1].y + from[i].y + from[i + 1].y) / 3;
  }
}
int roughness(vector<ContourFetch::ptInfo> &ptInfo, int smoothT, float *ret_MIN, float *ret_MAX, float *ret_RMSE)
{
  if (ptInfo.size() < 3)
    return -1;
  vector<acv_XY> buffPt1, buffPt2;
  buffPt1.resize(ptInfo.size());
  buffPt2.resize(ptInfo.size());
  for (int i = 0; i < ptInfo.size(); i++)
  {
    buffPt1[i] = ptInfo[i].pt;
  }

  vector<acv_XY> *smoothPt = &buffPt1;
  vector<acv_XY> *buffPt = &buffPt2;
  for (int i = 0; i < smoothT; i++)
  {
    if ((i & 1) == 0)
    {
      acvXY_pts_smooth(buffPt1, buffPt2);
      smoothPt = &buffPt2;
      buffPt = &buffPt1;
    }
    else
    {
      acvXY_pts_smooth(buffPt2, buffPt1);
      smoothPt = &buffPt1;
      buffPt = &buffPt2;
    }
  }
  float max = -999999, min = 999999;
  float RMSE = 0;

  for (int i = 0; i < ptInfo.size(); i++)
  {
    acv_Line line = {
      line_vec : (ptInfo[i].contourDir),
      line_anchor : ptInfo[i].pt,
    };

    // if(i==0)
    // {
    //   LOGI("pt:%f,%f  dir:%f,%f",ptInfo[i].pt_img.x,ptInfo[i].pt_img.y,ptInfo[i].contourDir.x,ptInfo[i].contourDir.y);
    // }
    float distance = acvDistance_Signed(line, (*smoothPt)[i]);
    //acvDistance(ptInfo[i].pt,(*smoothPt)[i]);
    //acvDistance_Signed(line,(*smoothPt)[i]);
    if (max < distance)
    {
      max = distance;
    }
    if (min > distance)
    {
      min = distance;
    }
    RMSE += distance * distance;
  }
  RMSE = sqrt(RMSE / ptInfo.size());
  if (ret_MIN)
    *ret_MIN = min;
  if (ret_MAX)
    *ret_MAX = max;
  if (ret_RMSE)
    *ret_RMSE = RMSE;
  return 0;
}

/*
  FeatureManager_sig360_circle_line Section
*/
FeatureManager_sig360_circle_line::FeatureManager_sig360_circle_line(const char *json_str) : FeatureManager_binary_processing(json_str)
{

  //LOGI(">>>>%s>>>>",json_str);
  root = NULL;
  int ret = reload(json_str);
  if (ret)
    throw std::invalid_argument("Error:FeatureManager_sig360_circle_line failed... ");

  ClearReport();
}

double *json_get_num(cJSON *root, char *path, char *dbg_str)
{
  double *pnum;
  if ((pnum = (double *)JFetch(root, path, cJSON_Number)) == NULL)
  {
    if (dbg_str)
    {
      LOGE("%s: Cannot get Number In path: %s", dbg_str, path);
    }
    else
    {
      LOGE("Cannot get Number In path: %s", path);
    }
    return NULL;
  }
  return pnum;
}

double *json_get_num(cJSON *root, char *path)
{
  return json_get_num(root, path, NULL);
}

#define JSON_GET_NUM(JROOT, PATH) json_get_num(JROOT, PATH, (char *)__func__)

char *json_find_str(cJSON *root, const char *key)
{
  char *str;
  if (!(getDataFromJsonObj(root, key, (void **)&str) & cJSON_String))
  {
    return NULL;
  }
  return str;
}

char *json_find_name(cJSON *root)
{
  return json_find_str(root, "name");
}

// Bounded copy into a fixed-size featureDef/report name[FeatureManager_NAME_LENGTH]
// buffer. Source is def-JSON controlled and otherwise unbounded; snprintf truncates
// and always null-terminates, preventing buffer overflow on overlong names.
static void copyFeatureName(char *dst, const char *src)
{
  snprintf(dst, FeatureManager_NAME_LENGTH, "%s", src);
}

typedef struct arc_data
{
  acv_XY pt1, pt2, pt3; //three points arc, the root of all info
  acv_Circle circleTar;
  float sAngle;
  float eAngle;
} arc_data;

arc_data convert3Pts2ArcData(acv_XY pt1, acv_XY pt2, acv_XY pt3)
{
  arc_data retD = {pt1 : pt1, pt2 : pt2, pt3 : pt3};

  acv_XY circumcenter = acvCircumcenter(pt1, pt2, pt3);
  retD.circleTar.circumcenter = circumcenter;
  retD.circleTar.radius = hypot(circumcenter.x - pt2.x, circumcenter.y - pt2.y);

  pt1.x -= circumcenter.x;
  pt1.y -= circumcenter.y;
  pt2.x -= circumcenter.x;
  pt2.y -= circumcenter.y;
  pt3.x -= circumcenter.x;
  pt3.y -= circumcenter.y;
  float angle1 = atan2(pt1.y, pt1.x);
  float angle2 = atan2(pt2.y, pt2.x);
  float angle3 = atan2(pt3.y, pt3.x);

  float angle21 = angle2 - angle1;
  float angle31 = angle3 - angle1;
  if (angle21 < 0)
    angle21 += 2 * M_PI;
  if (angle31 < 0)
    angle31 += 2 * M_PI;

  if (angle31 > angle21)
  {
    retD.sAngle = angle1;
    retD.eAngle = angle3;
  }
  else
  {
    retD.sAngle = angle3;
    retD.eAngle = angle1;
  }

  return retD;
}

int FeatureManager_sig360_circle_line::parse_arcData(cJSON *circle_obj)
{
  featureDef_circle cir;

  {
    char *tmpstr;
    cir.name[0] = '\0';
    if (tmpstr = json_find_name(circle_obj))
    {
      copyFeatureName(cir.name, tmpstr);
    }
  }

  double *pnum;

  if ((pnum = JSON_GET_NUM(circle_obj, "id")) == NULL) return -1;
  cir.id = (int)*pnum;
  LOGV("feature is an arc:%s %d", cir.name, cir.id);

  if ((pnum = JSON_GET_NUM(circle_obj, "margin")) == NULL) return -1;
  cir.initMatchingMargin = *pnum;

  // caliper/section locating (default contour). cal_width/length/step are in
  // DEF UNITS (mm); the per-primitive *_ReportGen function converts to px
  // (* ppmm) before constructing CaliperParams. Sentinels (-1) pass through
  // and trigger downstream fallbacks ("use initMatchingMargin" / "1px step").
  cir.locating = 0; cir.cal_count = CALIPER_PARSE_DEFAULT_COUNT; cir.cal_width = CALIPER_PARSE_DEFAULT_WIDTH; cir.cal_length = -1; cir.cal_step = -1;
  cir.cal_min_inliers = 0; cir.cal_max_error = 0; cir.cal_soft_reject = 0;
  cir.fit_mode = 0;  // 0=ls, 1=outer, 2=inner (LS-center envelope variants)
  // default caliper edge: dominant FALLING edge (white->dark) silhouette; explicit overrides.
  cir.edge_method = EdgeSelectParams::STRONGEST; cir.edge_polarity = EdgeSelectParams::FALLING;
  cir.edge_rel_strength = 0.15f; cir.edge_sigma = 0; cir.edge_span = 0; cir.edge_centroid = 0;
  cir.edge_nth = 0; cir.edge_min_strength = 0;
  {
    char *loc = (char *)JFetch(circle_obj, "locating", cJSON_String);
    if (loc && strcmp(loc, "caliper") == 0) cir.locating = 1;
    cJSON *calo = JFetch_OBJECT(circle_obj, "caliper");
    if (calo) { cir.cal_count = (int)JFetch_NUMBER_ex(calo, "count", CALIPER_PARSE_DEFAULT_COUNT);
                cir.cal_width = JFetch_NUMBER_ex(calo, "width", CALIPER_PARSE_DEFAULT_WIDTH);
                cir.cal_length = JFetch_NUMBER_ex(calo, "length", -1);
                cir.cal_step = JFetch_NUMBER_ex(calo, "step", -1);
                cir.cal_min_inliers = (int)JFetch_NUMBER_ex(calo, "min_inliers", 0);
                cir.cal_max_error = JFetch_NUMBER_ex(calo, "max_error", 0);
                cir.cal_soft_reject = JFetch_NUMBER_ex(calo, "soft_reject", 0);
                // Clamp against pathological caliper sizes that would DoS the
                // measurement loop (per-primitive cost ~ count * (2*width+1) *
                // length). Real-world calipers are tens; even at these caps
                // worst-case per primitive is ~10^8 ops -> completes in ~1s.
                // cal_length = -1 is the "use full" sentinel and passes through.
                if (cir.cal_count  >  CALIPER_MAX_COUNT)  cir.cal_count  = CALIPER_MAX_COUNT;
                if (cir.cal_width  >  CALIPER_MAX_WIDTH)  cir.cal_width  = CALIPER_MAX_WIDTH;
                if (cir.cal_length > CALIPER_MAX_LENGTH) cir.cal_length = CALIPER_MAX_LENGTH; }
    cJSON *edgeo = JFetch_OBJECT(circle_obj, "edge");
    if (edgeo) {
      cir.edge_method   = edge_method_from_string((char *)JFetch(edgeo, "method", cJSON_String));
      cir.edge_polarity = edge_polarity_from_string((char *)JFetch(edgeo, "polarity", cJSON_String));
      cir.edge_nth = (int)JFetch_NUMBER_ex(edgeo, "nth", 0);
      cir.edge_min_strength = JFetch_NUMBER_ex(edgeo, "min_strength", 0);
      cir.edge_rel_strength = JFetch_NUMBER_ex(edgeo, "rel_strength", 0.15f);
      cir.edge_sigma        = JFetch_NUMBER_ex(edgeo, "sigma", 0);
      cir.edge_span         = JFetch_NUMBER_ex(edgeo, "span", 0);
      cir.edge_centroid     = JFetch_NUMBER_ex(edgeo, "centroid", 0);
    }
    // Envelope fit mode — top-level on the arc def. "ls" (default) | "outer" | "inner".
    char *fm = (char *)JFetch(circle_obj, "fit_mode", cJSON_String);
    if (fm) {
      if      (strcmp(fm, "outer") == 0) cir.fit_mode = 1;
      else if (strcmp(fm, "inner") == 0) cir.fit_mode = 2;
      else                               cir.fit_mode = 0;
    }
  }

  acv_XY pt1, pt2, pt3;

  if ((pnum = JSON_GET_NUM(circle_obj, "pt1.x")) == NULL) return -1; pt1.x = *pnum;
  if ((pnum = JSON_GET_NUM(circle_obj, "pt1.y")) == NULL) return -1; pt1.y = *pnum;

  if ((pnum = JSON_GET_NUM(circle_obj, "pt2.x")) == NULL) return -1; pt2.x = *pnum;
  if ((pnum = JSON_GET_NUM(circle_obj, "pt2.y")) == NULL) return -1; pt2.y = *pnum;

  if ((pnum = JSON_GET_NUM(circle_obj, "pt3.x")) == NULL) return -1; pt3.x = *pnum;
  if ((pnum = JSON_GET_NUM(circle_obj, "pt3.y")) == NULL) return -1; pt3.y = *pnum;
  if ((pnum = JSON_GET_NUM(circle_obj, "direction")) == NULL) return -1;
  double direction = *pnum;

  cir.pt1 = pt1;
  cir.pt2 = pt2;
  cir.pt3 = pt3;

  cir.outter_inner = direction;

  LOGV("x:%f y:%f r:%f margin:%f",
       cir.circleTar.circumcenter.x,
       cir.circleTar.circumcenter.y,
       cir.circleTar.radius,
       cir.initMatchingMargin);
  if (cir.name[0] == '\0')
  {
    sprintf(cir.name, "@CIRCLE_%d", featureCircleList.size());
  }
  featureCircleList.push_back(cir);
  return 0;
}

/*
float FeatureManager_sig360_circle_line::find_search_key_points_longest_distance(vector<featureDef_line::searchKeyPoint> &skpsList)
{
  float maxDist=0;
  for(int i=0;i<skpsList.size()-1;i++)
  {
    for(int j=i+1;j<skpsList.size();j++)
    {
      float dist=acvDistance(skpsList[i].searchStart,skpsList[j].searchStart);
      if(maxDist<dist)
        maxDist=dist;
    }
  }
  return maxDist;
}*/

int FeatureManager_sig360_circle_line::FindFeatureDefIndex(int feature_id, FEATURETYPE *ret_type)
{
  if (ret_type == NULL)
    return -1;
  *ret_type = FEATURETYPE::NA;
  for (int i = 0; i < featureCircleList.size(); i++)
  {
    if (featureCircleList[i].id == feature_id)
    {
      *ret_type = FEATURETYPE::ARC;
      return i;
    }
  }

  for (int i = 0; i < featureLineList.size(); i++)
  {
    if (featureLineList[i].id == feature_id)
    {
      *ret_type = FEATURETYPE::LINE;
      return i;
    }
  }

  for (int i = 0; i < judgeList.size(); i++)
  {
    if (judgeList[i].id == feature_id)
    {
      *ret_type = FEATURETYPE::MEASURE;
      return i;
    }
  }

  for (int i = 0; i < auxPointList.size(); i++)
  {
    if (auxPointList[i].id == feature_id)
    {
      *ret_type = FEATURETYPE::AUX_POINT;
      return i;
    }
  }

  for (int i = 0; i < searchPointList.size(); i++)
  {
    if (searchPointList[i].id == feature_id)
    {
      *ret_type = FEATURETYPE::SEARCH_POINT;
      return i;
    }
  }
  return -1;
}

int FeatureManager_sig360_circle_line::FindFeatureReportIndex(FeatureReport_sig360_circle_line_single &report, int feature_id, FEATURETYPE *ret_type)
{
  if (ret_type == NULL)
    return -1;
  *ret_type = FEATURETYPE::NA;
  for (int i = 0; i < report.detectedCircles->size(); i++)
  {
    featureDef_circle *def = (*report.detectedCircles)[i].def;
    if (def == NULL)
      continue;
    if (def->id == feature_id)
    {
      *ret_type = FEATURETYPE::ARC;
      return i;
    }
  }

  for (int i = 0; i < report.detectedLines->size(); i++)
  {
    featureDef_line *def = (*report.detectedLines)[i].def;
    if (def == NULL)
      continue;
    if (def->id == feature_id)
    {
      *ret_type = FEATURETYPE::LINE;
      return i;
    }
  }

  for (int i = 0; i < report.detectedAuxPoints->size(); i++)
  {
    featureDef_auxPoint *def = (*report.detectedAuxPoints)[i].def;
    if (def == NULL)
      continue;
    if (def->id == feature_id)
    {
      *ret_type = FEATURETYPE::AUX_POINT;
      return i;
    }
  }

  for (int i = 0; i < report.detectedSearchPoints->size(); i++)
  {
    featureDef_searchPoint *def = (*report.detectedSearchPoints)[i].def;
    if (def == NULL)
      continue;
    if (def->id == feature_id)
    {
      *ret_type = FEATURETYPE::SEARCH_POINT;
      return i;
    }
  }

  for (int i = 0; i < report.judgeReports->size(); i++)
  {
    FeatureReport_judgeDef *def = (*report.judgeReports)[i].def;
    if (def == NULL)
      continue;
    if (def->id == feature_id)
    {
      *ret_type = FEATURETYPE::MEASURE;
      return i;
    }
  }

  return -1;
}

// 0: *vec is the feature's direction. -1: this kind of feature has none (a
// circle, a point). -2: it has one, but not on this part -- the line was not
// found, was not measured yet, or does not exist. A caller that can do without
// a direction may only do so on -1: -2 is a failed measurement.
int FeatureManager_sig360_circle_line::ParseMainVector(float flip_f, FeatureReport_sig360_circle_line_single &report, int feature_id, acv_XY *vec)
{
  if (vec == NULL)
    return -1;
  FEATURETYPE type;
  int idx = FindFeatureReportIndex(report, feature_id, &type);
  if (idx < 0)
    return -2;
  switch (type)
  {

  case MEASURE:
  case ARC:
  case AUX_POINT:
    return -1;
  case LINE:
  {
    const int line_status = (*report.detectedLines)[idx].status;
    if (line_status == FeatureReport_sig360_circle_line_single::STATUS_NA ||
        line_status == FeatureReport_sig360_circle_line_single::STATUS_UNSET)
    {
      return -2;
    }
    acv_LineFit line = (*report.detectedLines)[idx].line;
    *vec = line.line.line_vec;
    return 0;
  }
  case SEARCH_POINT:
  {
    FeatureReport_searchPointReport sPoint = (*report.detectedSearchPoints)[idx];

    // if (sPoint.status == FeatureReport_sig360_circle_line_single::STATUS_NA)
    // {
    //   return -2;
    // }
    if (sPoint.def->subtype != featureDef_searchPoint::anglefollow)
      return -1;
    acv_XY line_vec;
    int ret_val = ParseMainVector(flip_f, report, sPoint.def->data.anglefollow.target_id, &line_vec);
    if (ret_val < 0)
      return ret_val;
    float angle = sPoint.def->data.anglefollow.angleDeg * M_PI / 180;
    if (flip_f < 0)
      angle *= -1;
    acv_XY ret_vec = acvRotation(sin(angle), cos(angle), 1, line_vec);
    *vec = ret_vec;
    return 0;
  }
  break;
  }
  return -1;
}

acv_XY FeatureManager_sig360_circle_line::ParseMainVector(featureDef_searchPoint *def_sp)
{

  if (def_sp->subtype != featureDef_searchPoint::anglefollow)
  {
    return acv_XY(NAN, NAN);
  }
  int linedef_id = def_sp->data.anglefollow.target_id;

  featureDef_line *defLine = NULL;
  for (int i = 0; i < featureLineList.size(); i++)
  {
    if (linedef_id == featureLineList[i].id)
    {
      defLine = &(featureLineList[i]);
      break;
    }
  }
  if (defLine == NULL)
  {
    return acv_XY(NAN, NAN);
  }

  acv_XY line_vec = acvVecSub(defLine->p1, defLine->p0);

  float angle = def_sp->data.anglefollow.angleDeg * M_PI / 180;

  LOGV("line_p1:%f %f  p0:%f %f", defLine->p1.x, defLine->p1.y, defLine->p0.x, defLine->p0.y);
  LOGV("line_vec:%f %f  angle:%f", line_vec.x, line_vec.y, angle);
  return acvRotation(sin(angle), cos(angle), 1, line_vec);
}

int FeatureManager_sig360_circle_line::lineCrossPosition(float flip_f, FeatureReport_sig360_circle_line_single &report, int obj1_id, int obj2_id, acv_XY *pt)
{
  if (pt == NULL)
    return -1;
  FEATURETYPE type1 = FEATURETYPE::NA, type2 = FEATURETYPE::NA;

  acv_XY vec1, vec2;

  if (ParseMainVector(flip_f, report, obj1_id, &vec1) != 0 ||
      ParseMainVector(flip_f, report, obj2_id, &vec2) != 0)
  {
    return -1;
  }

  acv_XY pt11, pt21;
  if (ParseLocatePosition(report, obj1_id, &pt11) != 0 ||
      ParseLocatePosition(report, obj2_id, &pt21) != 0)
  {
    return -1;
  }

  acv_XY pt12 = acvVecAdd(vec1, pt11);
  acv_XY pt22 = acvVecAdd(vec2, pt21);

  acv_XY cross = acvIntersectPoint(pt11, pt12, pt21, pt22);

  *pt = cross;
  return 0;
}

int FeatureManager_sig360_circle_line::ParseLocatePosition(FeatureReport_sig360_circle_line_single &report, int feature_id, acv_XY *pt)
{
  if (pt == NULL)
    return -1;
  FEATURETYPE type;
  int idx = FindFeatureReportIndex(report, feature_id, &type);
  if (idx < 0)
    return -1;
  switch (type)
  {

  case MEASURE:
    return -1;
  case ARC:
  {
    FeatureReport_circleReport cir = (*report.detectedCircles)[idx];

    if (cir.status == FeatureReport_sig360_circle_line_single::STATUS_NA)
    {
      return -2;
    }
    *pt = cir.circle.circle.circumcenter;
    return 0;
  }

  case AUX_POINT:
  {
    FeatureReport_auxPointReport aPoint = (*report.detectedAuxPoints)[idx];
    if (aPoint.status == FeatureReport_sig360_circle_line_single::STATUS_NA)
    {
      return -2;
    }
    *pt = aPoint.pt;
    return 0;
  }
  case LINE:
  {
    FeatureReport_lineReport line_report = (*report.detectedLines)[idx];
    if (line_report.status == FeatureReport_sig360_circle_line_single::STATUS_NA)
    {
      return -2;
    }
    acv_LineFit line = line_report.line;
    *pt = line.line.line_anchor;
    return 0;
  }
  case SEARCH_POINT:
  {
    FeatureReport_searchPointReport sPoint = (*report.detectedSearchPoints)[idx];
    if (sPoint.status == FeatureReport_sig360_circle_line_single::STATUS_NA)
    {
      return -2;
    }

    *pt = sPoint.pt;
    return 0;
  }
  break;
  }
  return -1;
}

double JfetchStrNUM(cJSON *obj, char *path)
{
  double *num = JFetch_NUMBER(obj, path);
  if (num)
    return *num;

  char *str_num = JFetch_STRING(obj, path);
  if (str_num == NULL)
    return NAN;
  try
  {
    double dou = std::stod(str_num);

    return dou;
  }
  catch (...)
  {
  }
  LOGI("EXP.....");
  return NAN;
}
FeatureReport_judgeReport FeatureManager_sig360_circle_line::measure_process(FeatureReport_sig360_circle_line_single &report,
                                                                             float sine, float cosine, float flip_f,
                                                                             FeatureReport_judgeDef &judge)
{
  FeatureReport_judgeReport judgeReport = {0};
  judgeReport.def = &judge;
  judgeReport.status = FeatureReport_sig360_circle_line_single::STATUS_NA;
  LOGV("judge:%s  OBJ1:%d, OBJ2:%d subtype:%d", judge.name, judge.OBJ1_id, judge.OBJ2_id, judge.measure_type);
  LOGV("val:%f  USL:%f,LSL:%f", judge.targetVal, judge.USL, judge.LSL);

  FEATURETYPE type1 = FEATURETYPE::NA, type2 = FEATURETYPE::NA;
  int idx1 = FindFeatureReportIndex(report, judge.OBJ1_id, &type1);
  int idx2 = FindFeatureReportIndex(report, judge.OBJ2_id, &type2);
  if (idx1 < 0)
    return judgeReport;

  judgeReport.measured_val = NAN;
  bool notNA = false;
  switch (judge.measure_type)
  {
  case FeatureReport_judgeDef::ANGLE:
    if (((type1 == FEATURETYPE::LINE) || (type1 == FEATURETYPE::SEARCH_POINT)) &&
        ((type2 == FEATURETYPE::LINE) || (type2 == FEATURETYPE::SEARCH_POINT)))
    {

      FEATURETYPE type1 = FEATURETYPE::NA, type2 = FEATURETYPE::NA;

      acv_XY vec1, vec2;

      if (ParseMainVector(flip_f, report, judge.OBJ1_id, &vec1) != 0 ||
          ParseMainVector(flip_f, report, judge.OBJ2_id, &vec2) != 0)
      {
        break;
      }

      if (judge.data.ANGLE.signed_mode)
      {
        // Direction of each line modulo 180, rotation from line 1 to line 2,
        // minus the nominal, wrapped into (-90, 90]. No intersection, no
        // quadrant, no label point: two parallel lines give exactly 0. The
        // sign is CCW-positive in the part's frame: the vectors are in the
        // image frame, and a flipped part turns the other way, so the sign
        // follows flip_f. The UI (shapes/measure/angle.js, signedAngleDeg)
        // computes the same formula on the def; keep the two together.
        double a1 = atan2(vec1.y, vec1.x), a2 = atan2(vec2.y, vec2.x);
        double d = (a2 - a1) * 180.0 / M_PI;
        if (flip_f < 0) d = -d;
        d -= judge.data.ANGLE.nominal_deg;
        // The same seven readings as the UI's vectorAngleDeg (angle.js).
        typedef FeatureReport_judgeDef R;
        auto wrap180 = [](double v) { v = fmod(v, 180.0); if (v > 90.0) v -= 180.0; else if (v <= -90.0) v += 180.0; return v; };
        auto wrap360 = [](double v) { v = fmod(v, 360.0); if (v > 180.0) v -= 360.0; else if (v <= -180.0) v += 360.0; return v; };
        auto pos180  = [](double v) { v = fmod(v, 180.0); if (v < 0) v += 180.0; return v; };
        auto pos360  = [](double v) { v = fmod(v, 360.0); if (v < 0) v += 360.0; return v; };
        switch (judge.data.ANGLE.range)
        {
          case R::ANGLE_ABS90:     d = fabs(wrap180(d)); break;
          case R::ANGLE_DEG180:    d = pos180(d); break;
          case R::ANGLE_SIGNED180: d = wrap360(d); break;
          case R::ANGLE_DEG360:    d = pos360(d); break;
          case R::ANGLE_SUPP:      d = 180.0 - pos180(d); break;
          case R::ANGLE_COMP:      d = 90.0 - fabs(wrap180(d)); break;
          case R::ANGLE_SIGNED90:
          default:           d = wrap180(d); break;
        }
        judgeReport.measured_val = (float)d;
        notNA = true;
        break;
      }

      acv_XY pt11, pt21;
      if (ParseLocatePosition(report, judge.OBJ1_id, &pt11) != 0 ||
          ParseLocatePosition(report, judge.OBJ2_id, &pt21) != 0)
      {
        break;
      }

      acv_XY pt12 = acvVecAdd(vec1, pt11);
      acv_XY pt22 = acvVecAdd(vec2, pt21);

      acv_XY interSectPt = acvIntersectPoint(pt11, pt12, pt21, pt22);
      acv_XY pt_mid = acvRotation(sine, cosine, flip_f, judge.data.ANGLE.pt);
      pt_mid = acvVecAdd(pt_mid, report.Center);

      acv_XY vec_mid = acvVecSub(pt_mid, interSectPt);

      if (acv2DDotProduct(vec1, vec_mid) < 0)
      {
        vec_mid = acvVecMult(vec_mid, -1);
      }

      if ((acv2DCrossProduct(vec1, vec2) < 0))
      {
        vec2 = acvVecMult(vec2, -1);
      }
      float sAngle = atan2(vec1.y, vec1.x);
      float eAngle = atan2(vec2.y, vec2.x);

      float midwayAngle = atan2(vec_mid.y, vec_mid.x);
      float angleDiff = (eAngle - sAngle);
      float angleDiff_mid = (midwayAngle - sAngle);
      if (angleDiff_mid > M_PI)
      {
        angleDiff_mid -= 2 * M_PI;
      }
      if (angleDiff_mid < -M_PI)
      {
        angleDiff_mid += 2 * M_PI;
      }

      if (angleDiff < -M_PI)
      {
        angleDiff += 2 * M_PI;
      }
      if (angleDiff > M_PI)
      {
        angleDiff -= M_PI;
      }

      LOGV("angleDiff:%f ", angleDiff * 180 / M_PI);
      LOGV("angleDiff_mid:%f", angleDiff_mid * 180 / M_PI);

      if (angleDiff_mid < 0)
      {
        angleDiff = M_PI - angleDiff;
      }
      if (angleDiff < abs(angleDiff_mid))
      {
        angleDiff = M_PI - angleDiff;
      }

      // LOGI("pt_: %f %f   %f %f",pt11.x,pt11.y,pt21.x,pt21.y);
      // LOGI("pt_mid:%f %f   interSectPt:%f %f",pt_mid.x,pt_mid.y,interSectPt.x,interSectPt.y);
      // LOGI("sAngle:%f eAngle:%f midwayAngle:%f",sAngle*180/M_PI,eAngle*180/M_PI,midwayAngle*180/M_PI);
      // LOGI("angleDiff:%f ",angleDiff*180/M_PI);
      // LOGI("angleDiff_mid:%f",angleDiff_mid*180/M_PI);

      // LOGI("vec_mid:%f %f",vec_mid.x,vec_mid.y);
      // LOGI("vec1:%f %f",vec1.x,vec1.y);
      // LOGI("vec2:%f %f",vec2.x,vec2.y);
      // LOGI("sAngle:%f eAngle:%f",sAngle*180/M_PI,eAngle*180/M_PI);
      // float angleDiff = (eAngle - sAngle)+20 * M_PI;
      // angleDiff=fmod(angleDiff, 2 * M_PI);

      judgeReport.measured_val = 180 * angleDiff / M_PI; //Convert to degree
      notNA = true;
    }

    break;
  case FeatureReport_judgeDef::DISTANCE:
  {
    int ret;
    acv_XY vec1, pt1, pt2;

    if (ParseLocatePosition(report, judge.OBJ1_id, &pt1) != 0 ||
        ParseLocatePosition(report, judge.OBJ2_id, &pt2) != 0)
    {

      judgeReport.measured_val = NAN;
      break;
    }
    int baseLine_id = judge.ref_baseLine_id;
    if (baseLine_id < 0)
      baseLine_id = judge.OBJ1_id;
    ret = ParseMainVector(flip_f, report, baseLine_id, &vec1);
    if (ret == -2)
    {
      // The reference line exists but was not found on this part. The distance
      // between the two points is NOT the distance asked for -- it is never
      // smaller, so a part that is too short could read as good.
      judgeReport.measured_val = NAN;
      break;
    }
    if (ret != 0)
    { // the reference has no direction (circle, point): point to point is meant
      judgeReport.measured_val = acvDistance(pt1, pt2);
    }
    else
    {
      acv_Line line;
      line.line_vec = vec1;
      line.line_anchor = pt1;
      pt1 = acvClosestPointOnLine(pt2, line);
      judgeReport.measured_val = acvDistance(pt1, pt2);
    }

    notNA = true;
  }
  break;
  case FeatureReport_judgeDef::RADIUS:
  {
    if (type1 != FEATURETYPE::ARC)
      break;
    FeatureReport_circleReport cir = (*report.detectedCircles)[idx1];
    if (cir.status == FeatureReport_sig360_circle_line_single::STATUS_NA)
    {
      judgeReport.measured_val = NAN;
      notNA = false;
    }
    else
    {
      judgeReport.measured_val = cir.circle.circle.radius;
      notNA = true;
    }
  }
  break;

  case FeatureReport_judgeDef::CIRCLE_INFO:
  {
    if (type1 != FEATURETYPE::ARC)
    {
      // Cross-type ref (e.g. circle_info pointing at a line) must NA out,
      // not leave measured_val uninitialised -> garbage propagating through
      // the linear-normalize block and leaking nan/inf into the JSON output.
      judgeReport.measured_val = NAN;
      notNA = false;
      break;
    }

    FeatureReport_circleReport cir = (*report.detectedCircles)[idx1];

    if (cir.status == FeatureReport_sig360_circle_line_single::STATUS_NA)
    {
      judgeReport.measured_val = NAN;
      notNA = false;
    }
    else
    {

      notNA = true;
      switch (judge.data.CIRCLE_INFO.info_type)
      {
      case FeatureReport_judgeDef::data::CIRCLE_INFO::MAX_DIAMETER:
        judgeReport.measured_val = cir.maxD;
        break;
      case FeatureReport_judgeDef::data::CIRCLE_INFO::MIN_DIAMETER:
        judgeReport.measured_val = cir.minD;
        break;
      case FeatureReport_judgeDef::data::CIRCLE_INFO::ROUGHNESS_MAX:
        judgeReport.measured_val = cir.roughness_MAX;
        break;
      case FeatureReport_judgeDef::data::CIRCLE_INFO::ROUGHNESS_MIN:
        judgeReport.measured_val = cir.roughness_MIN;
        break;
      default:
        judgeReport.measured_val = NAN;
        notNA = false;
        break;
      }

      if (judgeReport.measured_val != judgeReport.measured_val)
      {
        notNA = false;
      }
    }
  }
  break;
  case FeatureReport_judgeDef::SIGMA:
  {
    judgeReport.measured_val = 0;
  }
  break;
  case FeatureReport_judgeDef::CALC:
  {
    // for(int i=0;i<judge.data.CALC.post_exp.size();i++)
    // {
    //   (*report.judgeReports)[0].measured_val;
    //   LOGI("post_exp[%d]:%s",i,judge.data.CALC.post_exp[i].c_str());
    // }

    judgeReport.status = FeatureReport_sig360_circle_line_single::STATUS_UNSET;
    float res;
    int errCode = judge_CALC(report, judge, &res);
    judgeReport.measured_val = res;
    if (errCode == 0)
    {
      if (res == res)
      {
        notNA = true;
      }
      else
      {
        judgeReport.status = FeatureReport_sig360_circle_line_single::STATUS_NA;
        judgeReport.measured_val = NAN;
      }
    }
  }
  break;
  }

  { //Add adjust value
    auto DEF=judgeReport.def;


    judgeReport.measured_val =
      (judgeReport.measured_val - DEF->value_A)
      *(DEF->value_Y - DEF->value_X)
      /(DEF->value_B - DEF->value_A)
      +DEF->value_X;

    // The remap can manufacture NaN/inf out of a perfectly good measurement
    // (value_A==value_B slips through older defs as 0/0). notNA was decided
    // BEFORE the remap, and NaN>USL / NaN<LSL are both false, so without this
    // check a NaN measurement is judged SUCCESS and the part passes.
    if (!std::isfinite(judgeReport.measured_val))
    {
      notNA = false;
      judgeReport.status = FeatureReport_sig360_circle_line_single::STATUS_NA;
      judgeReport.measured_val = NAN;
    }
  }

  if (notNA)
  {
    float USL = flip_f < 0 ? judgeReport.def->USL_b : judgeReport.def->USL;
    float LSL = flip_f < 0 ? judgeReport.def->LSL_b : judgeReport.def->LSL;
    if (std::isnan(USL) || std::isnan(LSL))
    {
      // No limit to judge by. Every comparison with NaN is false, so this used
      // to come out as SUCCESS: a part of any size passed. (Logged at parse.)
      judgeReport.status = FeatureReport_sig360_circle_line_single::STATUS_NA;
    }
    else if (judgeReport.measured_val > USL ||
        judgeReport.measured_val < LSL)
    {
      judgeReport.status = FeatureReport_sig360_circle_line_single::STATUS_FAILURE;
    }
    else
    {
      judgeReport.status = FeatureReport_sig360_circle_line_single::STATUS_SUCCESS;
    }

    
    if(judgeReport.status == FeatureReport_sig360_circle_line_single::STATUS_NA)
    {
      judgeReport.measured_val=NAN;
    }




  }

  int preSta=judgeReport.status;
  if(judgeReport.def->NAasNG)
  {
    if(judgeReport.status == FeatureReport_sig360_circle_line_single::STATUS_NA)
    {
      judgeReport.status=FeatureReport_sig360_circle_line_single::STATUS_FAILURE;
    }
  }
  if(judgeReport.def->NGasNA)
  {
    if(judgeReport.status == FeatureReport_sig360_circle_line_single::STATUS_FAILURE)
    {
      judgeReport.status=FeatureReport_sig360_circle_line_single::STATUS_NA;
    }
  }

  LOGV(">>>NAG:%d NGA:%d pre-sta:%d sta:%d",
    judgeReport.def->NAasNG,judgeReport.def->NGasNA,
    preSta,judgeReport.status);
  

  return judgeReport;
}



FeatureReport_judgeReport FeatureManager_sig360_circle_line::Judge_ReportGen(
  FeatureReport_judgeDef *def,
  FeatureReport_sig360_circle_line_single &singleReport,
  float cached_sin,float cached_cos,float flip_f)
{

  FeatureReport_judgeDef judge = *def;
  FeatureReport_judgeReport report = measure_process(singleReport, cached_sin, cached_cos, flip_f, judge);
  report.def = def;
  return report;
}

FeatureReport_auxPointReport FeatureManager_sig360_circle_line::APointMatching_ReportGen(  
  featureDef_auxPoint *def,
  FeatureReport_sig360_circle_line_single &singleReport,
  float sine,float cosine,float flip_f
  )
{



      // featureDef_auxPoint &apoint = *detectedAuxPoints[j].def;
      // if (apoint.subtype == featureDef_auxPoint::lineCross)
      // {
      //   //No value to convert, id only
      // }
      // else if (apoint.subtype == featureDef_auxPoint::centre)
      // {
      //   //No value to convert, id only
      // }
  FeatureReport_auxPointReport rep;
  rep.status = FeatureReport_sig360_circle_line_single::STATUS_NA;
  rep.na_reason[0] = 0;
  rep.def = def;
  switch (def->subtype)
  {
  case featureDef_auxPoint::lineCross:
  {
    acv_XY cross;
    int ret = lineCrossPosition(flip_f, singleReport,
                                def->data.lineCross.line1_id,
                                def->data.lineCross.line2_id, &cross);
    if (ret < 0)
    {
      return rep;
    }
    // acvIntersectPoint returns (NAN, NAN) for parallel or degenerate lines --
    // it guards its own denominator -- but nothing here checked the result, so
    // the report went out as SUCCESS with a position that is not a number. The
    // JSON prints that as `x: null`, and a consumer trusting the status takes
    // NaN into its geometry, where it spreads silently.
    //
    // A point that is not a number is not a successful measurement.
    if (!std::isfinite(cross.x) || !std::isfinite(cross.y))
    {
      snprintf(rep.na_reason, sizeof(rep.na_reason), "lines are parallel");
      LOGE_EVERY_N(50, "aux_point id=%d: line %d and line %d do not intersect -- NA",
                   def->id, def->data.lineCross.line1_id, def->data.lineCross.line2_id);
      return rep;   // still STATUS_NA
    }

    rep.status = FeatureReport_sig360_circle_line_single::STATUS_SUCCESS;
    rep.pt = cross;
    return rep;
  }

  case featureDef_auxPoint::centre:
  {
    if (this->signature_feature_id == def->data.centre.obj1_id)
    {
      rep.status = FeatureReport_sig360_circle_line_single::STATUS_SUCCESS;
      rep.pt = singleReport.Center;
      return rep;
    }
    acv_XY retXY;
    int ret_val = ParseLocatePosition(singleReport, def->data.centre.obj1_id, &retXY);
    if (ret_val != 0)
    {
      return rep;
    }
    rep.status = FeatureReport_sig360_circle_line_single::STATUS_SUCCESS;
    rep.pt = retXY;
    return rep;
  }
  }
  return rep;
}

FeatureReport_searchPointReport FeatureManager_sig360_circle_line::searchPoint_process(FeatureReport_sig360_circle_line_single &report,
                                                                                       acv_XY center,
                                                                                       float sine, float cosine, float flip_f, float thres,
                                                                                       featureDef_searchPoint &def, edgeTracking &eT)
{
  FeatureReport_searchPointReport rep;
  rep.status = FeatureReport_sig360_circle_line_single::STATUS_NA;
  rep.na_reason[0] = 0;   // no reason yet
  rep.def = &def;
  def.tmp_pt.size();
  switch (def.subtype)
  {
  case featureDef_searchPoint::anglefollow:
  {
    acv_XY vec;
    int ret_val;

    {

      ret_val = ParseMainVector(flip_f, report, def.data.anglefollow.target_id, &vec);
      if (getenv("SP_LEGACY_DUMP"))
        fprintf(stderr, "[SPLEG] ENTER id=%d locating=%d target_id=%d ParseMainVector=%d vec=(%.4f,%.4f)\n",
                def.id, def.locating, def.data.anglefollow.target_id, ret_val, vec.x, vec.y);
      if (ret_val < 0)
      {
        break;
      }
      float angle = def.data.anglefollow.angleDeg * M_PI / 180;
      if (flip_f < 0)
      {
        angle = -angle; //depends on flip or not invert the angle
      }

      // LOGI("spoint id:%d  line vec:%f %f",def.id, vec.x, vec.y);
      vec = acvRotation(sin(angle), cos(angle), 1, vec); //No need to do the flip rotation
      // LOGI("Angle:%f", angle * 180 / M_PI);
      // LOGI("line vec:%f %f", vec.x, vec.y);
    }

    // acv_XY pt = acvRotation(sine, cosine, flip_f, def.data.anglefollow.position); //Rotate the default point
    // pt = acvVecAdd(pt, center);
    acv_XY pt = def.data.anglefollow.position;

    if (flip_f > 0)
    {
      vec = acvVecMult(vec, -1);
    }
    float width = def.width;
    float margin = def.margin;

    vec = acvVecNormalize(vec);

    int searchDir = 1;
    int searchDir_NA_FLAG = -9999;
    if (def.data.anglefollow.search_far == true)
    {
      vec.x *= -1;
      vec.y *= -1;
      searchDir = -1;
    }
    else
    {
    }
    // acvDrawCrossX(originalImage,
    //       (int)(pt_info.pt.x),(int)(pt_info.pt.y),
    //       2,255,100,255,2);

    // barVec    = parallel to the rendered width-bar (= `vec` from
    //             ParseMainVector after the angleDeg rotation).
    // searchVec = the scanline direction (axis the scan walks along to
    //             find the edge), perpendicular to barVec.
    // Historically these were `searchVec_nor` / `searchVec` — `_nor`
    // means "normal OF" (i.e. perpendicular), but it reads like
    // "normalized" and trips people up. Renamed for clarity.
    acv_XY barVec = vec;
    acv_XY searchVec = acvVecNormal(vec);

    LOGV("pt:%f %f", pt.x, pt.y);
    LOGV("barVec:%f %f", barVec.x, barVec.y);
    LOGV("searchVec:%f %f", searchVec.x, searchVec.y);

    // Caliper/section locating (docs/caliper_primitive_locating_design.md):
    // a single caliper straddling the expected edge along the search vector.
    // pt/margin/width are image-px here; eT image is offset-cropped. Default
    // (locating==0) keeps the legacy contour search below unchanged.
    if (def.locating == 1)
    {
      // A search point SCANS for the FIRST edge hit along the ray (CoreHub model:
      // remap region, gradient along scan, per-column first-hit, topmost). It must
      // NOT average across the width (that smooths/shifts the first hit). Lay
      // `width` parallel scan columns one-sided from pt over `margin` along
      // barVec (already flipped for search_far; SearchPointCV's "searchDir"
      // parameter is in fact the bar-direction axis along which the columns
      // are laid out); find first-hit edge per column.
      //
      // Then ONE answer for the whole window, and it is a TOP selection, not an
      // average of per-column answers: take the edge nearest the search origin
      // across every column (min perpCoord -- the apex of the cap), and
      // peak-weight-average only the edges within `considerRange` of it. See
      // the TOP selection block in SearchPointCV.cpp.
      //
      // This comment used to say "robustly combine (median + inlier mean)",
      // which is not what the code does and matters: a median tolerates losing
      // columns, an apex search does not. If the window is truncated the real
      // apex may be in the part that was cut, and the surviving columns then
      // agree on a DIFFERENT edge -- with full strength, a consistent consider
      // band and a stable weighted average. That was the case for refusing a
      // clipped window; since 2026-09-20 it is measured by default and the
      // clip geometry goes into the record instead (see allowClipped below).
      acv_XY off = eT.getImgOffset();
      acv_XY out; float str;
      bool ok;
      // M2: robust CoreHub-ported first-hit scan (rectify + X-sobel + topmost).
      // Region is centered at pt spanning +/-margin along the search dir, so
      // pass margin as the half-depth. Polarity maps from the def edge_polarity
      // (RISING=dark->light). edge_surpress/blur/consider defaults match CoreHub.
      // Default to the OUTER silhouette edge: parts are dark objects on a bright
      // backlit background, so entering the object from outside is bright->dark
      // (LIGHT_TO_DARK). Explicit def polarity still overrides.
      //
      // ANY now means what the word says: EITHER direction (SP_BOTH, which
      // search_point_cv implements as e = fabsf(e)). It used to fall through
      // this chain to the LIGHT_TO_DARK initialiser, so a def that asked for
      // "any" silently got "falling" -- the UI offered three choices and the
      // machine ran two, with nothing anywhere saying which. SP_BOTH existed
      // in the enum and in the scanner the whole time and was simply
      // unreachable from a def.
      //
      // This CHANGES BEHAVIOUR for a def that relies on ANY meaning "the
      // sensible default for a backlit silhouette". None exists on this bench
      // (test1.hydef sets falling on all 11 edges), but one elsewhere might, so
      // it is logged: a bidirectional scan takes the first edge of either sign,
      // which on a noisy background can be an earlier one than the silhouette.
      // A def that wants the outer edge should say `falling`, and the UI now
      // seeds exactly that.
      SPEdgeType sp_et = SP_LIGHT_TO_DARK;
      if (def.edge_polarity == EdgeSelectParams::RISING)  sp_et = SP_DARK_TO_LIGHT;
      else if (def.edge_polarity == EdgeSelectParams::FALLING) sp_et = SP_LIGHT_TO_DARK;
      else {
        sp_et = SP_BOTH;
        LOGI_EVERY_N(200, "search_point: edge polarity 'any' -> bidirectional scan "
                          "(was silently 'falling' before 2026-08-25)");
      }
      // search_far IS A POLARITY, NOT ONLY A SIDE.
      //
      // The legacy contour search above (locating==0) does two things for
      // search_far: it flips `vec` -- so the scan starts from the other side
      // -- and it passes searchDir=-1 into getContourPointsWithInLineContour,
      // where it flips the contour-orientation test (dotP*flip_f > cosSim).
      // The orientation test is taken against the bar vector that was just
      // flipped, so the two cancel: legacy search_far keeps the SAME absolute
      // edge orientation and only starts from the far side. This path
      // inherited the vec flip alone. A flipped window reverses the gradient
      // axis, so "falling" then names the edge of the OPPOSITE absolute
      // orientation -- one flip where the legacy had two.
      //
      // Measured on 93007 8G2570062B: @search_point_2_copy_copy_copy_copy
      // (angle +90) and ...[1] (angle -90, search_far) are a 0.15 mm wire-
      // width pair. sig360 reads 0.147. Here both landed on the same outer
      // edge, 0.000, and the orientation-essential judge on that pair threw
      // the whole part away. With the polarity inverted for the search_far
      // point: 0.149, stable from margin 0.1 to 0.45, all eight judges OK.
      // `any` has no side and is left alone.
      if (def.data.anglefollow.search_far)
      {
        if      (sp_et == SP_LIGHT_TO_DARK) sp_et = SP_DARK_TO_LIGHT;
        else if (sp_et == SP_DARK_TO_LIGHT) sp_et = SP_LIGHT_TO_DARK;
      }
      // What the def SAID, not what `> 0` guessed. See featureDef_searchPoint's
      // edge_set for why those are different questions.
      const uint32_t said = def.edge_set;

      // min_strength is a REQUIRED base value in caliper mode: the gradient
      // floor decides which edges exist at all, so a guess here is a guess at
      // the measurement. Missing means NA, and the NA says which knob.
      if (!(said & featureDef_searchPoint::EDGE_SET_MIN_STRENGTH))
      {
        snprintf(rep.na_reason, sizeof(rep.na_reason), "edge.min_strength unset");
        rep.status = FeatureReport_sig360_circle_line_single::STATUS_NA;
        LOGE_EVERY_N(50, "search_point id=%d: edge.min_strength is not set -- NA. "
                         "A strength floor cannot be guessed; it decides which "
                         "edges exist.", def.id);
        break;
      }
      float edgeSuppress = def.edge_min_strength;
      int relMoved = 0;
      // edge.nth, on the same terms as the caliper path: an index, used when
      // the method IS nth. It was parsed for search points and then dropped --
      // search_point_cv was never given it -- so a def could ask for the second
      // edge and silently measure the first, which is the failure mode that
      // `blur` and `mask_dilate` were removed for.
      const int spNth = (def.edge_method == EdgeSelectParams::NTH) ? def.edge_nth : 0;
      // The other methods are not implemented here and never have been: this
      // scan takes the nearest hit by construction. Say so rather than letting
      // the word on the screen stand for something the machine does not do.
      if (def.edge_method != EdgeSelectParams::FIRST && def.edge_method != EdgeSelectParams::NTH)
        LOGW_EVERY_N(200, "search_point id=%d: edge.method is not 'first' or 'nth' -- a search "
                          "point takes the NEAREST hit along its search axis, so the setting has "
                          "no effect here. (1 line in 200)", def.id);

      // include_range is an OPTIONAL band: absent means the step is not
      // applied, and an explicit 0 means the same thing said out loud. Both
      // used to become 2.0 px.
      float includeRangePx = (said & featureDef_searchPoint::EDGE_SET_INCLUDE_RANGE)
                             ? def.include_range : 0.0f;

      float alphaKeep  = def.alpha_keep;            // 0 = none (algorithm default)
      bool spClipped = false;
      ok = search_point_cv(eT.getImageCv(), acvVecSub(pt, off), barVec,
                           margin, width, sp_et, edgeSuppress,
                           includeRangePx, alphaKeep,
                           eT.getBacpac(),
                           &out, &str, def.id, &rep.cal_hits, &spClipped,
                           DbgEmit("edge_profile") ? &rep.cal_peaks : nullptr,
                           def.rel_strength, &relMoved, def.dist_decay,
                           &rep.clip, def.min_rows, spNth,
                           def.moment_mult, &rep.moments);
      // The scale the panel needs to express an offset in the def's own units.
      if (DbgEmit("edge_profile") && eT.getBacpac() && eT.getBacpac()->sampler)
        rep.cal_peaks.mmpp = eT.getBacpac()->sampler->mmpP_ideal();
      // SAY WHEN THE RELATIVE RULE IS THE ONE DECIDING.
      //
      // relMoved is set when the nearest candidate that clears min_strength is
      // NOT the one that was measured -- i.e. the answer came from
      // rel_strength, not from the def's own floor. That is worth knowing
      // because rel_strength is relative to whatever else is in the window: it
      // moves when a neighbour or a burr arrives, and the measured point can
      // move with it. A def in that state is one edge-profile session away from
      // not being.
      if (relMoved > 0)
        LOGW_EVERY_N(500, "search_point id=%d: the answer came from "
                          "edge.rel_strength (%.2f), not from min_strength "
                          "(%.0f) -- %d nearer candidate(s) cleared the floor "
                          "and were dropped by the relative rule. Set the floor "
                          "against the edge profile.",
                     def.id, def.rel_strength, edgeSuppress, relMoved);
      // Lens correction (full-image px). A search point is a single robust
      // centroid (no line/circle fit), so undistorting the final point is the
      // exact lens correction for it. The per-column display hits are
      // undistorted too so the overlay stays in the same frame. No-op unless a
      // valid lensCalib is present. The raw image (eT image) carries no other
      // distortion correction, so this is where it belongs.
      FeatureManager_BacPac *sp_bp = eT.getBacpac();
      bool sp_lens = sp_bp && sp_bp->lensCalib && sp_bp->lensCalib->ok;
      // cal_hits stay in raw (per-column) image-frame px -- the overlay just
      // visualizes where the search picked up, no measurement uses them, so
      // skip the lens-undistort cost. ONLY the final centroid (rep.pt) gets
      // the per-point lens correction below.
      acv_XY sOff = (sp_bp && sp_bp->sampler) ? sp_bp->sampler->getOriginOffset() : acv_XY{0.f, 0.f};
      for (auto &h : rep.cal_hits)
      {
        h.pt = acvVecAdd(h.pt, off);
      }
      // The band centre came back in the crop's frame like the hits; put it in
      // image px so the record can redraw the rectangle where it really was.
      rep.clip.pt = acvVecAdd(rep.clip.pt, off);
      if (ok)
      {
        // A SEARCH POINT MEASURES ONE AXIS. THE OTHER IS NOT A MEASUREMENT.
        //
        // The scan finds a peak per row across the search direction and picks
        // one; the coordinate ALONG THE BAR that comes back with it is the
        // strength-weighted mean of the accepted rows -- "where along the bar
        // the edge happened to be strongest". It moves with contrast, with a
        // speck of dirt, with the threshold. Measured this session while
        // changing nothing but a gate: one search point moved 18.5um and
        // another 72um purely along the bar, with the edge itself unmoved.
        //
        // The morph already knows how to be told this: an anchor carries a 2x2
        // precision, and an edge anchor sets w_minor = 0 so only the search
        // normal constrains the warp (solve_tps, mode 2, which is the default).
        // The switch is the def's `anchor_corner`, and on the 10155 def all
        // nine search points have it TRUE -- so every one of them is feeding
        // that unmeasured coordinate into the TPS as though it were data.
        //
        // Not corrected here, because forcing w_minor would silently change the
        // warp on every def in the field -- the same reason edge.rel_strength
        // became a number instead of being deleted. Said out loud instead, with
        // the size of the fabricated correction, so it can be turned off per
        // def by somebody who has looked.
        if (def.data.anglefollow.anchor_corner)
        {
          const acv_XY d = acvVecSub(out, acvVecSub(pt, off));
          const float alongBar = d.x * barVec.x + d.y * barVec.y;
          const float mmpp_sp = eT.getBacpac() && eT.getBacpac()->sampler
                              ? eT.getBacpac()->sampler->mmpP_ideal() : 0.f;
          if (fabsf(alongBar) > 0.5f)
            LOGW_EVERY_N(200, "search_point id=%d: anchor_corner=true, but a search "
                              "point localizes ONE axis. The along-bar coordinate is "
                              "%.2f px (%.1f um) from the anchor and is not a "
                              "measurement -- it is going into the TPS as one. Set "
                              "anchor_corner=false unless this scan really finds a "
                              "corner.",
                         def.id, alongBar, alongBar * mmpp_sp * 1000.0f);
        }
        rep.pt = acvVecAdd(out, off);
        if (sp_lens)
        {
          // Lift image-frame px → full-sensor px (sampler holds the user's
          // ROI offset), undistort with the full-sensor lens model, drop back.
          float x = rep.pt.x + sOff.x, y = rep.pt.y + sOff.y;
          lens_undistort_point(*sp_bp->lensCalib, x, y);
          rep.pt.x = x - sOff.x; rep.pt.y = y - sOff.y;
        }
        // Manual offset: shift along the scanline direction (searchVec).
        // Shifting along barVec would be cancelled by the WebUI's
        // closestPointOnLine projection (line runs along barVec
        // through inspAdjObj.x/y). Applied AFTER lens correction so the
        // operator nudge lands in the corrected measurement frame.
        if (def.manual_offset != 0)
          rep.pt = acvVecAdd(rep.pt, acvVecMult(searchVec, def.manual_offset));
        rep.status = FeatureReport_sig360_circle_line_single::STATUS_SUCCESS;

        // How much of the search window actually had image under it.
        //
        // `width` is a count of parallel scan columns, and each column that
        // finds an edge contributes one hit. A column whose samples fall
        // outside the frame contributes nothing -- correctly, there is no image
        // there -- so a window that hangs off the edge quietly measures from
        // whatever fraction is left, and reports SUCCESS exactly as a full one
        // does.
        //
        // Measured on the bench, 2026-08-27, from a recorded 321x287 ROI crop:
        // search point [4][1][1] (id=7) configured 21 columns and returned 3,
        // all three sitting at x = 1.1..1.8 px against the left border. Status
        // 0. The judge it feeds read 0.9303mm where the same part on an
        // uncropped frame reads 1.1322mm -- 0.2mm, with nothing anywhere saying
        // the measurement rested on 3 samples out of 21.
        //
        // Reported ALWAYS. Whether a window that runs outside the image is
        // refused is a policy switch (INSP_CALIPER_REFUSE_CLIPPED, default off);
        // the counts and the band geometry are recorded either way.
        {
          rep.cal_used  = (int)rep.cal_hits.size();
          rep.cal_total = (width > 1.f) ? (int)width : 1;

          // THE RULE: an answer that did not come from the full scan is NA.
          //
          // Not a coverage RATIO -- that was the first attempt and it is the
          // wrong test. A healthy feature routinely returns fewer hits than it
          // has columns, because a column with no edge over min_strength
          // contributes nothing: [4] on this bench configures 48 columns,
          // returns 29, and is nowhere near a border. Counting hits would call
          // that clipped too.
          //
          // What matters is whether the WINDOW was the window the def asked
          // for. If any sample of the band fell outside the image, the scan was
          // truncated and whatever came back is a best-effort over the
          // remainder -- possibly a good number, but not the measurement that
          // was specified, and nothing downstream can tell the difference.
          //
          // DEFAULT: a clipped band is NOT refused (2026-09-20). On 10221
          // BOS-LT12BH4211 every recorded frame lost the two total-width scans
          // and the top-line scan to this gate although the edge they measure
          // was in the picture -- the band is 13 mm wide and the part sits
          // where the station puts it. The clip geometry is in the record
          // (`clip`) for anyone who wants to judge it afterwards, and
          // INSP_CALIPER_REFUSE_CLIPPED=1 brings the refusal back.
          static const bool allowClipped = []{
            const char *e = getenv("INSP_CALIPER_REFUSE_CLIPPED");
            return !(e && atoi(e) != 0);
          }();
          if (spClipped && allowClipped)
            LOGW_EVERY_N(50, "search_point id=%d: scan band runs off the image (%d/%d samples, nearest %+.0fpx) -- measured from what was in frame",
                         def.id, rep.clip.samples_off, rep.clip.samples_total,
                         (rep.clip.nearest_bad == rep.clip.nearest_bad) ? rep.clip.nearest_bad : 0.0f);
          if (spClipped && !allowClipped)
          {
            rep.pt.x = NAN; rep.pt.y = NAN;
            rep.status = FeatureReport_sig360_circle_line_single::STATUS_NA;
            // Say what was actually missing, in the numbers that mean it.
            //
            // This line used to print cal_used/cal_total as "N of M columns had
            // image". Those are reported EDGE HITS (capped at 600) over the
            // band's row count -- not a coverage figure at all. On a recorded
            // frame it read "600 of 1017", which invites "41% of the window was
            // off-frame"; the band was 1.18% off, entirely on the far side.
            //
            // near/far is the part worth reading: the first hit is taken at the
            // SMALLEST perpCoord, so missing samples at a positive perpCoord sit
            // further out than any answer and cannot have changed it.
            const float nb = rep.clip.nearest_bad;
            snprintf(rep.na_reason, sizeof(rep.na_reason),
                     "scan window off-frame: %d/%d samples, %d/%d rows, nearest %+.0fpx (%s)",
                     rep.clip.samples_off, rep.clip.samples_total,
                     rep.clip.rows_off, rep.clip.rows_total,
                     (nb == nb) ? nb : 0.0f,
                     (nb != nb) ? "none" : (nb < 0 ? "NEAR side" : "far side"));
            LOGE_EVERY_N(20, "search_point id=%d: the scan window runs off the "
                             "image (%d/%d columns) -- NA, not a partial "
                             "measurement. Widen the camera ROI or move the "
                             "feature inward.",
                         def.id, rep.cal_used, rep.cal_total);
          }
        }
      }
      else
      {
        rep.pt.x = NAN; rep.pt.y = NAN;
        rep.status = FeatureReport_sig360_circle_line_single::STATUS_NA;
        // Say something, rather than leaving the reason blank. An NA with no
        // reason is indistinguishable on screen from every other kind of NA,
        // and this one has a specific meaning: the scan ran and found no edge
        // that cleared min_strength inside the band -- so the band or the floor
        // is where to look, not the def.
        if (spNth > 0)
          snprintf(rep.na_reason, sizeof(rep.na_reason),
                   "edge.nth=%d: fewer than %d edges over min_strength in the band",
                   spNth, spNth + 1);
        else
          snprintf(rep.na_reason, sizeof(rep.na_reason),
                   "no edge over min_strength in the search band");
      }
      LOGV("caliper spoint rep.pt:%f %f, status:%d", rep.pt.x, rep.pt.y, rep.status);
      break;
    }

    m_sections.resize(0);

    acv_Line line = {line_vec : barVec, line_anchor : pt};
    acv_Line start_line = line;

    start_line.line_anchor = acvVecMult(searchVec, -999);                         //back margin vector
    start_line.line_anchor = acvVecAdd(start_line.line_anchor, line.line_anchor); //add line_anchor

    // LOGI("line vec %f %f, search_far:%d",line.line_vec.x,line.line_vec.y,def.data.anglefollow.search_far);
    // LOGI("line_anchor %f %f",line.line_anchor.x,line.line_anchor.y);

    if (searchDir != searchDir_NA_FLAG)
      edge_grid.getContourPointsWithInLineContour(line,
                                                  width / 2,
                                                  margin,
                                                  searchDir, m_sections, 999999, 0);

    float nearestDist = 99999999;
    acv_XY nearestPt;

    // for( auto &section_info:m_sections)
    // {
    //   for( auto &pt_info:section_info.section)
    //   {

    //     acv_XY pt=pt_info.pt_img;
    //     // LOGI("[%d]:%.2f %.2f",j,pt.x,pt.y);

    //     // originalImage->CVector[(int)pt.y][(int)pt.x*3]=255;
    //     originalImage->CVector[(int)pt.y][(int)pt.x*3+0]=255;
    //     // originalImage->CVector[(int)pt.y][(int)pt.x*3+2]=255;
    //   }
    // }

    ContourFetch::contourMatchSec *best_section_info = NULL;
    int nearestPt_idx = -1;
    for (auto &section_info : m_sections)
    {
      eT.initTracking(section_info, 0);
      for (int i = 0; i < section_info.section.size(); i++)
      {
        auto &pt_info = section_info.section[i];
        float dist = acvDistance(start_line, pt_info.pt);
        if (nearestDist > dist)
        {
          nearestPt = pt;
          nearestPt_idx = i;
          nearestDist = dist;
          best_section_info = &section_info;
        }
      }
    }

    if (getenv("SP_LEGACY_DUMP"))
    {
      int totPts = 0; for (auto &si : m_sections) totPts += si.section.size();
      fprintf(stderr, "[SPLEG] id=%d pt=(%.2f,%.2f) barVec=(%.4f,%.4f) searchVec=(%.4f,%.4f) margin=%.2f width=%.2f search_far=%d sections=%zu totPts=%d nearestIdx=%d nearestDist=%.3f\n",
              def.id, pt.x, pt.y, barVec.x, barVec.y, searchVec.x, searchVec.y,
              margin, width, (int)def.data.anglefollow.search_far, m_sections.size(), totPts, nearestPt_idx, nearestDist);
      if (best_section_info)
      {
        // scanline(=searchVec) and bar(=barVec) projection range of the selected section, relative to pt
        float pMin=1e9,pMax=-1e9,aMin=1e9,aMax=-1e9; acv_XY extPerpPt={0,0}; float extPerp=1e9;
        for (auto &pi : best_section_info->section){
          acv_XY d={pi.pt.x-pt.x, pi.pt.y-pt.y};
          float pr=d.x*searchVec.x+d.y*searchVec.y;
          float ar=d.x*barVec.x+d.y*barVec.y;
          if(pr<pMin)pMin=pr; if(pr>pMax)pMax=pr; if(ar<aMin)aMin=ar; if(ar>aMax)aMax=ar;
          if(pr<extPerp){extPerp=pr;extPerpPt=pi.pt;}
        }
        fprintf(stderr, "[SPLEG]   bestSec n=%zu perp[%.2f,%.2f] along[%.2f,%.2f] minPerpPt=(%.2f,%.2f)\n",
                best_section_info->section.size(), pMin,pMax,aMin,aMax, extPerpPt.x,extPerpPt.y);
      }
    }

    if (nearestDist < 9999999 && best_section_info != NULL)
    {

      {
        // nearestPt

        int distance = 20;
        int startIdx = nearestPt_idx - distance;
        if (startIdx < 0)
          startIdx = 0;
        int endIdx = nearestPt_idx + distance;
        if (endIdx >= best_section_info->section.size())
          endIdx = best_section_info->section.size() - 1;
        def.tmp_pt.resize(0);
        for (int i = startIdx; i <= endIdx; i++)
        {
          def.tmp_pt.push_back(best_section_info->section[i]);
        }

        float rMIN, rMAX, rRMSE;
        roughness(def.tmp_pt, 5, &rMIN, &rMAX, &rRMSE);
        // LOGI("roughness: rMIN:%f,rMAX:%f,rRMSE:%f", rMIN,rMAX,rRMSE);
      }

      float accC = 0;
      nearestPt = acvVecMult(nearestPt, 0);
      for (auto &pt_info : best_section_info->section)
      {
        float dist = acvDistance(start_line, pt_info.pt);
        float reng = 2;
        if (nearestDist + reng > dist)
        {

          // float n = checkPtNoise(pt_info);
          // float abs_sobel=hypot(pt_info.sobel.x,pt_info.sobel.y);
          // LOGI(">>>noise:%f  cur:%f |sobel|:%f",n,pt_info.curvature,n/abs_sobel);
          // if(abs(n/abs_sobel)>0.1)continue;

          float W = 1 - (dist - nearestDist) / reng;

          nearestPt = acvVecAdd(nearestPt, acvVecMult(pt_info.pt, W));
          accC += W;

          //acv_XY tmpPt = acvVecMult(nearestPt, 1.0 / accC);

          // LOGI("X:%f Y:%f D:%f W:%f",pt_info.pt.x,pt_info.pt.y,dist,W);
          // LOGI(">>>X:%f Y:%f noise:%f",tmpPt.x,tmpPt.y,n);
        }
      }

      if (accC == 0)
      {
        rep.pt.x = NAN;
        rep.pt.y = NAN;
        rep.status = FeatureReport_sig360_circle_line_single::STATUS_NA;
      }
      else
      {
        nearestPt = acvVecMult(nearestPt, 1.0 / accC);

        float ret_rsp;
        // LOGI("nearestPt:%f %f",nearestPt.x,nearestPt.y);
        //rep.pt = acvVecRadialDistortionRemove(nearestPt,param);
        rep.pt = nearestPt;
        rep.status = FeatureReport_sig360_circle_line_single::STATUS_SUCCESS;
        if (getenv("SP_LEGACY_DUMP"))
          fprintf(stderr, "[SPLEG]   id=%d FINAL=(%.3f,%.3f) accC=%.2f  (delta from pt: %.2f,%.2f)\n",
                  def.id, nearestPt.x, nearestPt.y, accC, nearestPt.x-pt.x, nearestPt.y-pt.y);
      }
    }
    else
    {
      rep.status = FeatureReport_sig360_circle_line_single::STATUS_NA;
    }

    LOGV("found:%d,rep.pt:%f %f, status:%d", 0, rep.pt.x, rep.pt.y, rep.status);
  }
  break;
  }

  return rep;
}

int FeatureManager_sig360_circle_line::parse_searchPointData(cJSON *jobj)
{

  featureDef_searchPoint searchPoint;

  {
    char *tmpstr;
    searchPoint.name[0] = '\0';
    if (tmpstr = json_find_name(jobj))
    {
      copyFeatureName(searchPoint.name, tmpstr);
    }
  }

  double *pnum;

  if ((pnum = JSON_GET_NUM(jobj, "id")) == NULL)
  {
    LOGE("No id");
    return -1;
  }
  searchPoint.id = (int)*pnum;
  LOGV("feature is an searchPoint:%s %d", searchPoint.name, searchPoint.id);

  //The subtype might be determined by definition file
  searchPoint.subtype = featureDef_searchPoint::anglefollow;

  searchPoint.margin =
      *JFetEx_NUMBER(jobj, "margin");

  searchPoint.width =
      *JFetEx_NUMBER(jobj, "width");

  // caliper/section locating (default contour). docs/caliper_primitive_locating_design.md
  // A search point scans for the FIRST edge hit, so default method = FIRST
  // (not STRONGEST) to match the legacy nearest-edge semantics.
  searchPoint.locating = 0;
  searchPoint.edge_method = EdgeSelectParams::FIRST;
  searchPoint.edge_polarity = EdgeSelectParams::ANY;
  searchPoint.edge_nth = 0; searchPoint.edge_min_strength = 0;
  searchPoint.include_range = 0;
  searchPoint.manual_offset = 0;
  searchPoint.alpha_keep = 0;
  searchPoint.dist_decay = 0;   // off: same answer as before it existed
  searchPoint.min_rows = 0;     // off
  searchPoint.moment_mult = 3.0f;   // diagnostic only; 0 turns the moments off
  // Today's hard-coded rule, as the default. A def that says nothing keeps
  // exactly the behaviour it has always had.
  searchPoint.rel_strength = 0.40f;
  searchPoint.edge_set = 0;
  {
    char *loc = (char *)JFetch(jobj, "locating", cJSON_String);
    if (loc && strcmp(loc, "caliper") == 0) searchPoint.locating = 1;
    cJSON *edgeo = JFetch_OBJECT(jobj, "edge");
    if (edgeo) {
      searchPoint.edge_method   = edge_method_from_string((char *)JFetch(edgeo, "method", cJSON_String));
      searchPoint.edge_polarity = edge_polarity_from_string((char *)JFetch(edgeo, "polarity", cJSON_String));
      searchPoint.edge_nth = (int)JFetch_NUMBER_ex(edgeo, "nth", 0);
      // JFetch_NUMBER_ex defaults to NAN, and that NaN is the only thing that
      // tells "the def never mentioned this" apart from "the def said 0".
      // Keep both: the bit records that the def spoke, the value records what
      // it said.
      auto take = [&](const char *key, uint32_t bit, float *dst) -> void {
        double v = JFetch_NUMBER_ex(edgeo, key);
        if (std::isnan(v)) return;
        *dst = (float)v;
        searchPoint.edge_set |= bit;
      };
      auto takeInt = [&](const char *key, uint32_t bit, int *dst) -> void {
        double v = JFetch_NUMBER_ex(edgeo, key);
        if (std::isnan(v)) return;
        *dst = (int)v;
        searchPoint.edge_set |= bit;
      };
      take   ("min_strength",  featureDef_searchPoint::EDGE_SET_MIN_STRENGTH,  &searchPoint.edge_min_strength);
      take   ("include_range", featureDef_searchPoint::EDGE_SET_INCLUDE_RANGE, &searchPoint.include_range);
      take   ("manual_offset", featureDef_searchPoint::EDGE_SET_MANUAL_OFFSET, &searchPoint.manual_offset);
      take   ("alpha_keep",    featureDef_searchPoint::EDGE_SET_ALPHA_KEEP,    &searchPoint.alpha_keep);
      take   ("rel_strength",  featureDef_searchPoint::EDGE_SET_REL_STRENGTH,  &searchPoint.rel_strength);
      take   ("dist_decay",    featureDef_searchPoint::EDGE_SET_DIST_DECAY,   &searchPoint.dist_decay);
      takeInt("min_rows",      featureDef_searchPoint::EDGE_SET_MIN_ROWS,     &searchPoint.min_rows);
      take   ("moment_mult",   featureDef_searchPoint::EDGE_SET_MOMENT_MULT,  &searchPoint.moment_mult);
      // mask_dilate is gone (2026-08-26). Say so rather than ignoring it: a def
      // that carries the key was tuned by somebody who believed it did
      // something, and silently dropping it is how a knob becomes folklore.
      if (!std::isnan(JFetch_NUMBER_ex(edgeo, "mask_dilate")))
        LOGE_EVERY_N(50, "search_point id=%d: edge.mask_dilate is no longer a "
                         "knob and is ignored -- it dilated an object mask that "
                         "has had no producer since 2026-05-29.", searchPoint.id);
    }
  }

  switch (searchPoint.subtype)
  {
  case featureDef_searchPoint::anglefollow:
  {
    if ((pnum = JSON_GET_NUM(jobj, "angleDeg")) == NULL) return -1;
    searchPoint.data.anglefollow.angleDeg = *pnum;
    if ((pnum = JSON_GET_NUM(jobj, "ref[0].id")) == NULL) return -1;
    int _tid = (int)*pnum;
    // Self-referential search_point (ref pointing back at its own id) causes a
    // SIGSEGV deep in the search-point processing path because the matching
    // pipeline follows the ref to read an in-progress / uninitialised report.
    // Reject at parse time -- real-world defs never self-reference.
    if (_tid == searchPoint.id)
    {
      LOGE("%s: search_point id:%d ref points to itself (self-reference rejected)",
           __func__, searchPoint.id);
      return -1;
    }
    searchPoint.data.anglefollow.target_id = _tid;
    if ((pnum = JSON_GET_NUM(jobj, "pt1.x")) == NULL) return -1;
    searchPoint.data.anglefollow.position.x = *pnum;
    if ((pnum = JSON_GET_NUM(jobj, "pt1.y")) == NULL) return -1;
    searchPoint.data.anglefollow.position.y = *pnum;

    void *target;
    searchPoint.data.anglefollow.search_far = false;
    int type = getDataFromJson(jobj, "search_far", &target);
    if (type == cJSON_False)
    {
      searchPoint.data.anglefollow.search_far = false;
    }
    else if (type == cJSON_True)
    {
      searchPoint.data.anglefollow.search_far = true;
    }

    searchPoint.data.anglefollow.locating_anchor = false;
    type = getDataFromJson(jobj, "locating_anchor", &target);
    if (type == cJSON_False)
    {
      searchPoint.data.anglefollow.locating_anchor = false;
    }
    else if (type == cJSON_True)
    {
      searchPoint.data.anglefollow.locating_anchor = true;
    }

    // User tag: is this anchor a corner (2D-localized) or an edge (1D)? Drives the
    // per-anchor precision in the TPS morph (mode 2). Default edge.
    searchPoint.data.anglefollow.anchor_corner = false;
    if (getDataFromJson(jobj, "anchor_corner", &target) == cJSON_True)
      searchPoint.data.anglefollow.anchor_corner = true;

    LOGV("searchPoint.x:%f Y:%f angleDeg:%f tar_id:%d",
         searchPoint.data.anglefollow.position.x,
         searchPoint.data.anglefollow.position.y,
         searchPoint.data.anglefollow.angleDeg,
         searchPoint.data.anglefollow.target_id);
  }
  break;
  default:
    return -1;
  }

  searchPointList.push_back(searchPoint);

  return 0;
}

int FeatureManager_sig360_circle_line::parse_auxPointData(cJSON *jobj)
{
  featureDef_auxPoint auxPoint;

  auxPoint.name[0] = '\0';
  if (char *tmpstr = JFetEx_STRING(jobj, "name"))
    copyFeatureName(auxPoint.name, tmpstr);
  double *pnum;

  if ((pnum = JSON_GET_NUM(jobj, "id")) == NULL) return -1;
  auxPoint.id = (int)*pnum;
  LOGV("feature is an auxPoint:%s %d", auxPoint.name, auxPoint.id);

  if (JFetch_OBJECT(jobj, "ref[1]") != NULL)
  {
    //The subtype might be determined by definition file
    auxPoint.subtype = featureDef_auxPoint::lineCross;
    auxPoint.data.lineCross.line1_id = (int)*JFetEx_NUMBER(jobj, "ref[0].id");
    auxPoint.data.lineCross.line2_id = (int)*JFetEx_NUMBER(jobj, "ref[1].id");

    LOGV("id_1:%d id_2:%d",
         auxPoint.data.lineCross.line1_id, auxPoint.data.lineCross.line2_id);
  }
  else
  {
    auxPoint.subtype = featureDef_auxPoint::centre;
    auxPoint.data.centre.obj1_id = (int)*JFetEx_NUMBER(jobj, "ref[0].id");
    LOGV("the auxPoint is centre for the obj1_id:%d ",
         auxPoint.data.centre.obj1_id);
  }
  auxPointList.push_back(auxPoint);
  return 0;
}

// aux_line: { type:"aux_line", id, name, ref:[{id:A},{id:B}] } -- the line
// through points A and B. Anything else that calls itself aux_line (the
// editor's inherent "@__SIGNATURE__.orientation", one ref by name+keyTrace)
// is not a two-point line and is skipped, not rejected: that entry has been
// in every sig360 def for years and the core never read it.
int FeatureManager_sig360_circle_line::parse_auxLineData(cJSON *jobj)
{
  // JFetch, not JFetEx: the Ex form THROWS on a missing path, and the
  // inherent one-ref entry has no ref[1] at all.
  if (JFetch_OBJECT(jobj, "ref[1]") == NULL) return 1;
  double *a = JFetch_NUMBER(jobj, "ref[0].id");
  double *b = JFetch_NUMBER(jobj, "ref[1].id");
  if (a == NULL || b == NULL) return 1;

  featureDef_line line;
  line.name[0] = '\0';
  if (char *tmpstr = json_find_name(jobj)) copyFeatureName(line.name, tmpstr);
  double *pnum;
  if ((pnum = JSON_GET_NUM(jobj, "id")) == NULL) return -1;
  line.id = (int)*pnum;
  if (line.name[0] == '\0') sprintf(line.name, "@AUXLINE_%d", line.id);

  // Nothing about this line is searched for, so every search knob is inert;
  // set them to the parser's neutral values rather than leaving them to
  // whatever the stack held.
  line.MatchingMarginX = 0; line.initMatchingMargin = 0;
  line.p0 = acv_XY{0.f, 0.f}; line.p1 = acv_XY{0.f, 0.f};
  line.cache_r0 = line.cache_r1 = 0;
  line.lineTar = acv_Line{}; line.searchVec = acv_XY{0.f, 0.f}; line.searchEstAnchor = acv_XY{0.f, 0.f};
  line.vertex_touch_searching = false;
  line.locating = 0; line.fit_mode = 0;
  line.cal_count = CALIPER_PARSE_DEFAULT_COUNT; line.cal_width = CALIPER_PARSE_DEFAULT_WIDTH;
  line.cal_length = -1; line.cal_step = -1; line.cal_min_inliers = 0; line.cal_max_error = 0;
  line.cal_soft_reject = 0;
  line.edge_method = EdgeSelectParams::STRONGEST; line.edge_polarity = EdgeSelectParams::FALLING;
  line.edge_rel_strength = 0.15f; line.edge_sigma = 0; line.edge_span = 0; line.edge_centroid = 0; line.edge_nth = 0; line.edge_min_strength = 0;
  line.aux_pt1_id = (int)*a;
  line.aux_pt2_id = (int)*b;
  if (line.aux_pt1_id == line.aux_pt2_id)
  {
    LOGE("aux_line id=%d: both refs are feature %d -- a line needs two different points", line.id, line.aux_pt1_id);
    return -1;
  }
  LOGV("feature is an aux_line:%s %d through %d and %d", line.name, line.id, line.aux_pt1_id, line.aux_pt2_id);
  featureLineList.push_back(line);
  return 0;
}

featureDef_line lineDefDataPrep(featureDef_line pre) //,int id, float margin, acv_XY p0, acv_XY p1)
{
  featureDef_line &line = pre;
  // line.initMatchingMargin=margin;

  // line.p0=p0;
  // line.p1=p1;

  line.lineTar.line_anchor.x = (line.p0.x + line.p1.x) / 2;
  line.lineTar.line_anchor.y = (line.p0.y + line.p1.y) / 2;
  line.lineTar.line_vec.x = (line.p1.x - line.p0.x);
  line.lineTar.line_vec.y = (line.p1.y - line.p0.y);
  line.MatchingMarginX = hypot(line.lineTar.line_vec.x, line.lineTar.line_vec.y) / 2;
  line.lineTar.line_vec = acvVecNormalize(line.lineTar.line_vec);

  // if (direction < 0)
  // {
  //   line.lineTar.line_vec = acvVecMult(line.lineTar.line_vec, -1);
  // }

  acv_XY normal = acvVecNormal(line.lineTar.line_vec);

  line.searchVec = normal;

  line.searchEstAnchor = line.lineTar.line_anchor;
  // line.searchEstAnchor.x -= normal.x * line.initMatchingMargin;
  // line.searchEstAnchor.y -= normal.y * line.initMatchingMargin;

  LOGV("anchor.x:%f anchor.y:%f vec.x:%f vec.y:%f ,MatchingMargin:%f",
       line.lineTar.line_anchor.x,
       line.lineTar.line_anchor.y,
       line.lineTar.line_vec.x,
       line.lineTar.line_vec.y,
       line.initMatchingMargin);
  LOGV("searchVec X:%f Y:%f vX:%f vY:%f,searchDist:%f",
       line.searchEstAnchor.x,
       line.searchEstAnchor.y,
       line.searchVec.x,
       line.searchVec.y,
       line.searchDist);

  return line;
}

int FeatureManager_sig360_circle_line::parse_lineData(cJSON *line_obj)
{
  featureDef_line line;
  line.MatchingMarginX = 0;
  double *pnum;

  {
    char *tmpstr;
    line.name[0] = '\0';
    if (tmpstr = json_find_name(line_obj))
    {
      copyFeatureName(line.name, tmpstr);
    }
  }

  if ((pnum = JSON_GET_NUM(line_obj, "id")) == NULL) return -1;
  line.id = (int)*pnum;

  // LOGV("feature is a line:%s %d", line.name, line.id);

  if ((pnum = JSON_GET_NUM(line_obj, "margin")) == NULL) return -1;
  line.initMatchingMargin = (float)*pnum;

  // caliper/section locating (default contour). docs/caliper_primitive_locating_design.md
  // cal_width/length/step in DEF UNITS (mm); LineMatching_ReportGen converts
  // to px (/= mmpp) before the caliper engine consumes them.
  line.locating = 0; line.cal_count = CALIPER_PARSE_DEFAULT_COUNT; line.cal_width = CALIPER_PARSE_DEFAULT_WIDTH; line.cal_length = -1; line.cal_step = -1;
  line.cal_min_inliers = 0; line.cal_max_error = 0; line.cal_soft_reject = 0;
  // default caliper edge: dominant FALLING edge (white->dark), matching the backlit
  // dark-object-on-bright silhouette. Explicit def "edge.polarity" overrides.
  line.edge_method = EdgeSelectParams::STRONGEST; line.edge_polarity = EdgeSelectParams::FALLING;
  line.edge_rel_strength = 0.15f; line.edge_sigma = 0; line.edge_span = 0; line.edge_centroid = 0;
  line.edge_nth = 0; line.edge_min_strength = 0;
  {
    char *loc = (char *)JFetch(line_obj, "locating", cJSON_String);
    if (loc && strcmp(loc, "caliper") == 0) line.locating = 1;
    line.fit_mode = 0;
    {
      char *fm = (char *)JFetch(line_obj, "fit_mode", cJSON_String);
      if (fm)
      {
        if      (strcmp(fm, "front") == 0) line.fit_mode = 1;
        else if (strcmp(fm, "back")  == 0) line.fit_mode = 2;
        else                               line.fit_mode = 0;
      }
    }
    cJSON *calo = JFetch_OBJECT(line_obj, "caliper");
    if (calo) { line.cal_count = (int)JFetch_NUMBER_ex(calo, "count", CALIPER_PARSE_DEFAULT_COUNT);
                line.cal_width = JFetch_NUMBER_ex(calo, "width", CALIPER_PARSE_DEFAULT_WIDTH);
                line.cal_length = JFetch_NUMBER_ex(calo, "length", -1);
                line.cal_step = JFetch_NUMBER_ex(calo, "step", -1);
                line.cal_min_inliers = (int)JFetch_NUMBER_ex(calo, "min_inliers", 0);
                line.cal_max_error = JFetch_NUMBER_ex(calo, "max_error", 0);
                line.cal_soft_reject = JFetch_NUMBER_ex(calo, "soft_reject", 0);
                // Clamp pathological caliper sizes (see parse_arcData).
                if (line.cal_count  >  CALIPER_MAX_COUNT)  line.cal_count  = CALIPER_MAX_COUNT;
                if (line.cal_width  >  CALIPER_MAX_WIDTH)  line.cal_width  = CALIPER_MAX_WIDTH;
                if (line.cal_length > CALIPER_MAX_LENGTH) line.cal_length = CALIPER_MAX_LENGTH; }
    cJSON *edgeo = JFetch_OBJECT(line_obj, "edge");
    if (edgeo) {
      line.edge_method   = edge_method_from_string((char *)JFetch(edgeo, "method", cJSON_String));
      line.edge_polarity = edge_polarity_from_string((char *)JFetch(edgeo, "polarity", cJSON_String));
      line.edge_nth = (int)JFetch_NUMBER_ex(edgeo, "nth", 0);
      line.edge_min_strength = JFetch_NUMBER_ex(edgeo, "min_strength", 0);
      line.edge_rel_strength = JFetch_NUMBER_ex(edgeo, "rel_strength", 0.15f);
      line.edge_sigma        = JFetch_NUMBER_ex(edgeo, "sigma", 0);
      line.edge_span         = JFetch_NUMBER_ex(edgeo, "span", 0);
      line.edge_centroid     = JFetch_NUMBER_ex(edgeo, "centroid", 0);
    }
  }

  acv_XY p0, p1;
  if ((pnum = JSON_GET_NUM(line_obj, "pt1.x")) == NULL) return -1; p0.x = *pnum;
  if ((pnum = JSON_GET_NUM(line_obj, "pt1.y")) == NULL) return -1; p0.y = *pnum;
  if ((pnum = JSON_GET_NUM(line_obj, "pt2.x")) == NULL) return -1; p1.x = *pnum;
  if ((pnum = JSON_GET_NUM(line_obj, "pt2.y")) == NULL) return -1; p1.y = *pnum;
  line.p0 = p0;
  line.p1 = p1;

  if (line.name[0] == '\0')
  {
    sprintf(line.name, "@LINE_%d", featureLineList.size());
  }
  
  if(JFetch_TRUE(line_obj,"vertex_touch_searching"))
  {
    line.vertex_touch_searching=true;
  }
  else
  {
    line.vertex_touch_searching=false;
  }


  line = lineDefDataPrep(line);
  featureLineList.push_back(line);
  return 0;
}

int FeatureManager_sig360_circle_line::parse_objDetectData(cJSON *obj)
{
  featureDef_objDetect od;
  od.name[0] = '\0';
  { char *tmpstr; if ((tmpstr = json_find_name(obj))) copyFeatureName(od.name, tmpstr); }
  double *pnum;
  if ((pnum = JSON_GET_NUM(obj, "id")) == NULL) return -1; od.id = (int)*pnum;
  if ((pnum = JSON_GET_NUM(obj, "pt1.x")) == NULL) return -1; od.pt1.x = (float)*pnum;
  if ((pnum = JSON_GET_NUM(obj, "pt1.y")) == NULL) return -1; od.pt1.y = (float)*pnum;
  if ((pnum = JSON_GET_NUM(obj, "pt2.x")) == NULL) return -1; od.pt2.x = (float)*pnum;
  if ((pnum = JSON_GET_NUM(obj, "pt2.y")) == NULL) return -1; od.pt2.y = (float)*pnum;
  od.ignore_rotation    = JFetch_TRUE(obj, "ignore_rotation");
  od.ignore_translation = JFetch_TRUE(obj, "ignore_translation");
  od.downsample = (int)JFetch_NUMBER_ex(obj, "downsample", 1);
  if (od.downsample < 1) od.downsample = 1;
  // Optional bounds: NAN = unset (no limit on that side).
  const double NA = std::nan("");
  od.bright_mean_min = (float)JFetch_NUMBER_ex(obj, "bright_mean_min", NA);
  od.bright_mean_max = (float)JFetch_NUMBER_ex(obj, "bright_mean_max", NA);
  od.bright_max_min  = (float)JFetch_NUMBER_ex(obj, "bright_max_min",  NA);
  od.bright_max_max  = (float)JFetch_NUMBER_ex(obj, "bright_max_max",  NA);
  od.edge_mean_min   = (float)JFetch_NUMBER_ex(obj, "edge_mean_min",   NA);
  od.edge_mean_max   = (float)JFetch_NUMBER_ex(obj, "edge_mean_max",   NA);
  od.edge_max_min    = (float)JFetch_NUMBER_ex(obj, "edge_max_min",    NA);
  od.edge_max_max    = (float)JFetch_NUMBER_ex(obj, "edge_max_max",    NA);
  od.dark_thresh     = (float)JFetch_NUMBER_ex(obj, "dark_thresh",     NA);
  od.dark_ratio_min  = (float)JFetch_NUMBER_ex(obj, "dark_ratio_min",  NA);
  od.dark_ratio_max  = (float)JFetch_NUMBER_ex(obj, "dark_ratio_max",  NA);
  od.dark_area_min   = (float)JFetch_NUMBER_ex(obj, "dark_area_min",   NA);
  od.dark_area_max   = (float)JFetch_NUMBER_ex(obj, "dark_area_max",   NA);
  // "ng" = the part is bad, eject it. Anything else (including absent) = NA:
  // the region says the measurement cannot be trusted, not that the part failed.
  { char *s = NULL; cJSON *jf = cJSON_GetObjectItem(obj, "on_fail");
    if (jf && cJSON_IsString(jf)) s = jf->valuestring;
    od.on_fail = (s && strcmp(s, "ng") == 0)
               ? FeatureReport_sig360_circle_line_single::STATUS_FAILURE
               : FeatureReport_sig360_circle_line_single::STATUS_NA; }
  if (od.name[0] == '\0') sprintf(od.name, "@OBJDET_%d", (int)objDetectList.size());
  objDetectList.push_back(od);
  return 0;
}

void sign360_process(vector<acv_XY> &target, vector<acv_XY> &buffer)
{
#define SIG_SOFT_SIZE 5
  SignatureSoften(target, SIG_SOFT_SIZE);
  // SignatureSoften(target,buffer,10);
  // for(int i=0;i<target.size();i++)
  // {
  //   float diff =1*buffer[i].x;
  //   LOGI("DIFF:%f-%f=%f ",target[i].x,diff,target[i].x-diff);
  //   target[i].x-=diff;
  // }
}

int FeatureManager_sig360_circle_line::parse_sign360(cJSON *signature_obj)
{

  double *pnum;
  if ((pnum = JSON_GET_NUM(signature_obj, "id")) == NULL) return -1;
  this->signature_feature_id = (int)*pnum;
  cJSON *signature;
  if (!(getDataFromJsonObj(signature_obj, "signature", (void **)&signature) & cJSON_Object))
  {
    LOGE("The signature is not an cJSON_Object");
    return -1;
  }

  feature_signature.RELOAD(signature);

  // Capture the raw radius signature (absolute mm) BEFORE the in-place high-pass
  // below -- the shape-based mask needs the true silhouette, not the detail band.
  this->raw_sig_radius = feature_signature.signature_data;

  // The signature's reference origin (pt1, mm/ideal) + orientation: the center
  // the signature was sampled around. The shape localizer uses this as its origin
  // ("original center location") instead of an Otsu-derived centroid.
  cJSON *pt1 = NULL;
  if (getDataFromJsonObj(signature_obj, "pt1", (void **)&pt1) & cJSON_Object)
  {
    this->ref_center_mm.x = (float)JFetch_NUMBER_ex(pt1, "x", 0);
    this->ref_center_mm.y = (float)JFetch_NUMBER_ex(pt1, "y", 0);
    this->has_ref_center = true;
  }
  this->ref_orientation = (float)JFetch_NUMBER_ex(signature_obj, "orientation", 0);

  sign360_process(feature_signature.signature_data, signature_data_buffer);
  // signature_data_buffer

  return 0;
}

int FeatureManager_sig360_circle_line::parse_judgeData(cJSON *judge_obj)
{

  FeatureReport_judgeDef judge = {0};
  double *pnum;

  char *tmpstr = JFetEx_STRING(judge_obj, "name");
  if (tmpstr)
    copyFeatureName(judge.name, tmpstr);

  if ((pnum = JSON_GET_NUM(judge_obj, "id")) == NULL) return -1;
  judge.id = (int)*pnum;

  judge.orientation_essential = false; //false by default
  {

    int vType = getDataFromJson(judge_obj, "orientation_essential", NULL);
    if (vType == cJSON_True)
    {
      judge.orientation_essential = true;
    }
    else if (vType == cJSON_False)
    {
      judge.orientation_essential = false;
    }
  }

  judge.quality_essential = true; //true by default
  {

    int vType = getDataFromJson(judge_obj, "quality_essential", NULL);
    if (vType == cJSON_True)
    {
      judge.quality_essential = true;
    }
    else if (vType == cJSON_False)
    {
      judge.quality_essential = false;
    }
  }

  judge.NGasNA=false;
  if(JFetch_TRUE(judge_obj, "NGasNA"))
  {
    judge.NGasNA=true;
  }

  
  judge.NAasNG=false;
  if(JFetch_TRUE(judge_obj, "NAasNG"))
  {
    judge.NAasNG=true;
  }

  char *subtype = JFetEx_STRING(judge_obj, "subtype");
  if (subtype == NULL)
  {
    LOGE("%s: judge id:%d missing required \"subtype\"", __func__, judge.id);
    return -1;
  }

  judge.measure_type = FeatureReport_judgeDef::NA;

  if (strcmp(subtype, "sigma") == 0)
  {
    judge.measure_type = FeatureReport_judgeDef::SIGMA;
  }
  else if (strcmp(subtype, "radius") == 0)
  {
    judge.measure_type = FeatureReport_judgeDef::RADIUS;
  }
  else if (strcmp(subtype, "circle_info") == 0)
  {
    judge.measure_type = FeatureReport_judgeDef::CIRCLE_INFO;

    char *infotype = JFetch_STRING(judge_obj, "info_type");
    if (infotype == NULL)
    {
      LOGE("%s: judge id:%d circle_info missing required \"info_type\"", __func__, judge.id);
      return -1;
    }
    if (strcmp(infotype, "max_diameter") == 0)
    {
      judge.data.CIRCLE_INFO.info_type = judge.data.CIRCLE_INFO.MAX_DIAMETER;
    }
    else if (strcmp(infotype, "min_diameter") == 0)
    {
      judge.data.CIRCLE_INFO.info_type = judge.data.CIRCLE_INFO.MIN_DIAMETER;
    }
    else if (strcmp(infotype, "roughness_max") == 0)
    {
      judge.data.CIRCLE_INFO.info_type = judge.data.CIRCLE_INFO.ROUGHNESS_MAX;
    }
    else if (strcmp(infotype, "roughness_min") == 0)
    {
      judge.data.CIRCLE_INFO.info_type = judge.data.CIRCLE_INFO.ROUGHNESS_MIN;
    }
    else if (strcmp(infotype, "roughness_rmse") == 0)
    {
      judge.data.CIRCLE_INFO.info_type = judge.data.CIRCLE_INFO.ROUGHNESS_RMSE;
    }
  }
  else if (strcmp(subtype, "distance") == 0)
  {
    judge.measure_type = FeatureReport_judgeDef::DISTANCE;
  }
  else if (strcmp(subtype, "calc") == 0)
  {
    judge.measure_type = FeatureReport_judgeDef::CALC;

    judge.data.CALC.exp.assign("");
    judge.data.CALC.post_exp.clear();

    //BLOCK exp
    {
      char *exp = JFetch_STRING(judge_obj, "calc_f.exp");
      if (exp != NULL)
      {
        judge.data.CALC.exp.assign(exp);
      }
    }

    for (int k = 0; k < 1000; k++)
    {
      char tmpStr[50];
      sprintf(tmpStr, "calc_f.post_exp[%d]", k);
      char *pexp = JFetch_STRING(judge_obj, tmpStr);
      if (pexp == NULL)
        break;
      judge.data.CALC.post_exp.push_back(pexp);
      //LOGI("[%d]:%s",k,pexp);
    }
  }
  else if (strcmp(subtype, "angle") == 0)
  {
    judge.measure_type = FeatureReport_judgeDef::ANGLE;
    pnum = JFetch_NUMBER(judge_obj, "quadrant");
    if (pnum == NULL)
    {
      judge.data.ANGLE.quadrant = 0;
    }
    else
    {
      judge.data.ANGLE.quadrant = (int)*pnum;
    }

    judge.data.ANGLE.pt.x = *JFetEx_NUMBER(judge_obj, "pt1.x");
    judge.data.ANGLE.pt.y = *JFetEx_NUMBER(judge_obj, "pt1.y");

    // angle_mode "signed" + nominal_deg: see the struct note. Absent = classic.
    judge.data.ANGLE.signed_mode = false;
    judge.data.ANGLE.nominal_deg = 0;
    {
      char *am = JFetch_STRING(judge_obj, "angle_mode");
      // "signed" is the name the first build shipped with; "vector" is the
      // same mode now that it has a range option. Both mean: direction
      // vectors, no intersection, no quadrant.
      if (am != NULL && (strcmp(am, "signed") == 0 || strcmp(am, "vector") == 0)) judge.data.ANGLE.signed_mode = true;
      double *nd = JFetch_NUMBER(judge_obj, "nominal_deg");
      if (nd != NULL) judge.data.ANGLE.nominal_deg = (float)*nd;
      judge.data.ANGLE.range = FeatureReport_judgeDef::ANGLE_SIGNED90;
      char *ar = JFetch_STRING(judge_obj, "angle_range");
      if (ar != NULL)
      {
        typedef FeatureReport_judgeDef R;
        if      (strcmp(ar, "abs90") == 0)     judge.data.ANGLE.range = R::ANGLE_ABS90;
        else if (strcmp(ar, "deg180") == 0)    judge.data.ANGLE.range = R::ANGLE_DEG180;
        else if (strcmp(ar, "signed180") == 0) judge.data.ANGLE.range = R::ANGLE_SIGNED180;
        else if (strcmp(ar, "deg360") == 0)    judge.data.ANGLE.range = R::ANGLE_DEG360;
        else if (strcmp(ar, "supp") == 0)      judge.data.ANGLE.range = R::ANGLE_SUPP;
        else if (strcmp(ar, "comp") == 0)      judge.data.ANGLE.range = R::ANGLE_COMP;
      }
    }

    LOGV("quadrant:%d signed:%d nominal:%f", judge.data.ANGLE.quadrant,
         (int)judge.data.ANGLE.signed_mode, judge.data.ANGLE.nominal_deg);
  }
  else if (strcmp(subtype, "area") == 0)
  {
    judge.measure_type = FeatureReport_judgeDef::AREA;
  }

  if (judge.measure_type == FeatureReport_judgeDef::NA)
  {

    LOGV("the subtype:%s does not belong to what we support", subtype);
    LOGV("sigma,distance,angle,radius");
    return -1;
  }
  LOGV("feature is a measure/judge:%s id:%d subtype:%s", judge.name, judge.id, subtype);

  judge.targetVal_b = judge.targetVal = JfetchStrNUM(judge_obj, "value");

  judge.value_A = JfetchStrNUM(judge_obj, "value_A");
  judge.value_B = JfetchStrNUM(judge_obj, "value_B");

  judge.value_X = JfetchStrNUM(judge_obj, "value_X");
  judge.value_Y = JfetchStrNUM(judge_obj, "value_Y");

  if( judge.value_A!=judge.value_A ||
  judge.value_B!=judge.value_B ||
  judge.value_X!=judge.value_X ||
  judge.value_Y!=judge.value_Y ||
  judge.value_A==judge.value_B )// A==B makes the remap 0/0 or /0 -- an operator
  {                             // entering the same reading twice, not hostile input
    if(judge.value_A==judge.value_B && judge.value_A==judge.value_A)
      LOGE("judge:%s value_A==value_B(%f), remap disabled, using identity",judge.name,judge.value_A);
    judge.value_A=0;
    judge.value_B=1;
    judge.value_X=0;
    judge.value_Y=1;
  }

  judge.USL_b = judge.USL = JfetchStrNUM(judge_obj, "USL");
  judge.LSL_b = judge.LSL = JfetchStrNUM(judge_obj, "LSL");

  void *target;
  int type = getDataFromJson(judge_obj, "back_value_setup", &target);
  if (type == cJSON_True)
  {
    judge.targetVal_b = JfetchStrNUM(judge_obj, "value_b");
    judge.USL_b = JfetchStrNUM(judge_obj, "USL_b");
    judge.LSL_b = JfetchStrNUM(judge_obj, "LSL_b");
  }
  if (std::isnan(judge.USL) || std::isnan(judge.LSL) ||
      std::isnan(judge.USL_b) || std::isnan(judge.LSL_b))
    LOGE("judge:%s id:%d has a missing limit (front %f..%f, back %f..%f): that side is reported NA",
         judge.name, judge.id, judge.LSL, judge.USL, judge.LSL_b, judge.USL_b);
  
  pnum = JFetch_NUMBER(judge_obj, "ref[0].id");
  if (pnum == NULL)
    judge.OBJ1_id = -1;
  else
  {
    judge.OBJ1_id = *pnum;
  }

  pnum = JFetch_NUMBER(judge_obj, "ref[1].id"); //It's fine if we don't have OBJ2(ref[1])
  if (pnum == NULL)
    judge.OBJ2_id = -1;
  else
  {
    judge.OBJ2_id = *pnum;
  }

  pnum = JFetch_NUMBER(judge_obj, "ref_baseLine.id"); //It's fine if we don't have ref_baseLine
  if (pnum == NULL)
    judge.ref_baseLine_id = -1;
  else
  {
    judge.ref_baseLine_id = *pnum;
  }

  LOGV("value:%f USL:%f LSL:%f id1:%d id2:%d", judge.targetVal, judge.USL, judge.LSL, judge.OBJ1_id, judge.OBJ2_id);
  judgeList.push_back(judge);
  return 0;
}

// Object-frame mm polygon arrays, as carried by localization_include /
// localization_exclude. A file-scope function rather than the lambda it started
// as: the same arrays are now read from two placements -- the featureSet root
// and the @__SBM_INFO__ inherentfeature -- and those two reads sit in different
// scopes of parse_jobj().
static void parse_poly_array(cJSON *arr, std::vector<std::vector<acv_XY>> &out)
{
  out.clear();
  if (arr == NULL || !cJSON_IsArray(arr)) return;
  cJSON *poly = NULL;
  cJSON_ArrayForEach(poly, arr)
  {
    if (!cJSON_IsArray(poly)) continue;
    std::vector<acv_XY> pts;
    cJSON *pt = NULL;
    cJSON_ArrayForEach(pt, poly)
    {
      cJSON *jx = cJSON_GetObjectItem(pt, "x"), *jy = cJSON_GetObjectItem(pt, "y");
      if (cJSON_IsNumber(jx) && cJSON_IsNumber(jy))
        pts.push_back(acv_XY((float)jx->valuedouble, (float)jy->valuedouble));
    }
    if (pts.size() >= 3) out.push_back(std::move(pts));
  }
}

int FeatureManager_sig360_circle_line::parse_jobj()
{
  const char *type_str = JFetch_STRING(root, "type");
  const char *ver_str = JFetch_STRING(root, "ver");
  const char *unit_str = JFetch_STRING(root, "unit");
  if (type_str == NULL || ver_str == NULL || unit_str == NULL)
  {
    LOGE("ptr: type:<%p>  ver:<%p>  unit:<%p>", type_str, ver_str, unit_str);
    return -1;
  }

  cm.clear();
  LOGI("type:<%s>  ver:<%s>  unit:<%s>", type_str, ver_str, unit_str);

  this->matching_angle_margin = M_PI; //+-PI => 2PI matching margin
  this->matching_angle_offset = 0;    //original signature init matching angle
  this->matching_face = 0;            //front and back facing
  this->matching_without_signature = true;
  this->sigRelativeMatchSimThres=0.8;
  this->sigMatchSimThres=0.9;

  this->sigRelativeMatchSimThres=JFetch_NUMBER_ex(root, "sig_relative_match_sim_thres",0.8);
  
  this->sigMatchSimThres=JFetch_NUMBER_ex(root, "sig_match_sim_thres",0.7);

  this->sig_st1_matching_sim_thres=JFetch_NUMBER_ex(root, "sig_st1_matching_sim_thres",0.3);


  {
    double *margin_deg = JFetch_NUMBER(root, "matching_angle_margin_deg");
    if (margin_deg != NULL)
    {
      this->matching_angle_margin = *margin_deg * M_PI / 180;
      double *angle_offset_deg = JFetch_NUMBER(root, "matching_angle_offset_deg");
      if (angle_offset_deg != NULL)
      {
        this->matching_angle_offset = *angle_offset_deg * M_PI / 180;
      }
    }
    double *face = JFetch_NUMBER(root, "matching_face");
    if (face != NULL)
    {
      this->matching_face = (int)*face;
    }

    // Orientation-signature method (backward compatible: absent => contour_sig).
    this->matching_method = 0;
    char *mm = (char *)JFetch(root, "matching_method", cJSON_String);
    if (mm != NULL && strcmp(mm, "edge_sig") == 0)
      this->matching_method = 1;
    double *emins = JFetch_NUMBER(root, "edge_sig_min_strength");
    if (emins != NULL)
      this->edge_sig_min_strength = (float)*emins;
    double *estep = JFetch_NUMBER(root, "edge_sig_ray_step");
    if (estep != NULL && *estep > 0)
      this->edge_sig_ray_step = (float)*estep;

    // Localization engine: backward compatible (absent => sig360 signature).
    // "shape_based" switches to line2Dup + ROI-refine, trained from the
    // <base>.png sidecar (see trainShapeMatcher, called at the end of parse).
    this->locating_engine = 0;
    char *le = (char *)JFetch(root, "locating_engine", cJSON_String);
    if (le != NULL && strcmp(le, "shape_based") == 0)
      this->locating_engine = 1;
    // Which matcher the shape_based path uses: absent / "sbm" = line2Dup + ROI
    // refine, "lite" = sbm-lite (see the header). SHAPE_LOCATOR=lite|sbm is the
    // bench override, so one fleet of defs can be run on both.
    {
      const char *sl = (const char *)JFetch(root, "shape_locator", cJSON_String);
      if (const char *e = getenv("SHAPE_LOCATOR")) sl = e;
      this->shape_lite_want = (sl != NULL && strcmp(sl, "lite") == 0);
      double *lmx = JFetch_NUMBER(root, "shape_lite_max_results");
      this->shape_lite_max_results = (lmx != NULL && *lmx >= 1 && *lmx <= 50) ? (int)*lmx : 5;
    }
    char *refimg = (char *)JFetch(root, "reference_image", cJSON_String);
    this->reference_image_name = (refimg != NULL) ? refimg : "";
    // Optional localization ROI polygon (object-frame mm): [{x,y},...]. Restricts
    // shape-locator feature extraction to the rigid region (see loc_roi_mm).
    this->loc_roi_mm.clear();
    cJSON *roi = cJSON_GetObjectItem(root, "localization_roi");
    if (roi != NULL && cJSON_IsArray(roi))
    {
      cJSON *pt = NULL;
      cJSON_ArrayForEach(pt, roi)
      {
        cJSON *jx = cJSON_GetObjectItem(pt, "x"), *jy = cJSON_GetObjectItem(pt, "y");
        if (cJSON_IsNumber(jx) && cJSON_IsNumber(jy))
          this->loc_roi_mm.push_back(acv_XY((float)jx->valuedouble, (float)jy->valuedouble));
      }
    }
    // Pure-SBM native feature-extraction region: arrays of polygons (object-frame mm).
    // "localization_include" = where to extract gradient features; "localization_exclude"
    // = avoid areas subtracted from it. mask = union(include) AND-NOT union(exclude).
    // A migrated def bakes the sig360 silhouette into include; a fresh def authors it.
    parse_poly_array(cJSON_GetObjectItem(root, "localization_include"), this->loc_incl_mm);
    parse_poly_array(cJSON_GetObjectItem(root, "localization_exclude"), this->loc_excl_mm);

    // Explicit ROI refine points (object-frame mm flat array). Presence of the key
    // (even an empty array) switches the localizer to user-points mode; absence keeps
    // the legacy auto-selection.
    // The serialised training result, if this def carries one. Borrowed from
    // `root` -- valid for as long as the def JSON is, which covers the
    // trainShapeMatcher() call at the end of parse.
    // LEGACY placement. The successor is an inherentfeatures entry named
    // @__SBM_INFO__, read in the loop further down, which overrides this.
    //
    // Reading both is the whole of phase one. inherentfeatures is a CLOSED
    // vocabulary -- an unrecognised type makes the entire def fail to parse
    // (see the else branch at the end of that loop, and the loc_include
    // incident it caused once already) -- so a def carrying @__SBM_INFO__ is
    // unreadable by any core that predates this. With fifteen machines sharing
    // one def folder and no end-to-end update path yet, the writer cannot move
    // until every core can read it. This side goes first, on its own.
    this->shape_cache_in = cJSON_GetObjectItem(root, "__shape_cache");

    this->roi_pts_mm.clear();
    cJSON *roi_pts = cJSON_GetObjectItem(root, "roi_refine_points");
    this->roi_pts_set = (roi_pts != NULL && cJSON_IsArray(roi_pts));
    if (this->roi_pts_set)
    {
      cJSON *pt = NULL;
      cJSON_ArrayForEach(pt, roi_pts)
      {
        cJSON *jx = cJSON_GetObjectItem(pt, "x"), *jy = cJSON_GetObjectItem(pt, "y");
        if (cJSON_IsNumber(jx) && cJSON_IsNumber(jy))
          this->roi_pts_mm.push_back(acv_XY((float)jx->valuedouble, (float)jy->valuedouble));
      }
    }

    char *defp = (char *)JFetch(root, "_def_path", cJSON_String);
    this->def_path = (defp != NULL) ? defp : "";
    char *refp = (char *)JFetch(root, "_ref_image_path", cJSON_String);
    this->ref_image_path = (refp != NULL) ? refp : "";
    double *smin = JFetch_NUMBER(root, "shape_min_score");
    if (smin != NULL && *smin > 0) this->shape_min_score = (float)*smin;
    double *sastep = JFetch_NUMBER(root, "shape_angle_step_deg");
    if (sastep != NULL && *sastep > 0) this->shape_angle_step_deg = (float)*sastep;
    // shape_nms_angle: see the header. Absent keeps 360 (one pose per location),
    // so every def written before this reads and measures identically.
    double *snms = JFetch_NUMBER(root, "shape_nms_angle");
    if (snms != NULL && *snms > 0) this->shape_nms_angle = (float)*snms;
    // shape_match_scale: coarse-stage scene downscale. 1.0 = off.
    //
    // The ACTIVE band is (0.1, 1.0) -- sbm::ShapeMatcher tests
    // `match_scale < 1.0f && match_scale > 0.1f` in three places, and anything
    // outside it silently falls back to full-resolution matching. This used to
    // accept (0, 1.0], so 0.1 or 0.05 parsed happily and then did NOTHING: the
    // def asked for the most aggressive downscale available and got no
    // downscale at all, with no warning and no way to tell from the outside
    // except that it ran slower than 0.2. Reject out-of-band values loudly and
    // keep the default rather than storing a number that cannot take effect.
    double *smscale = JFetch_NUMBER(root, "shape_match_scale");
    if (smscale != NULL)
    {
      if (*smscale > 0.1 && *smscale <= 1.0) this->shape_match_scale = (float)*smscale;
      else
        LOGE("shape_match_scale %.4f is outside the usable band (0.1, 1.0] and "
             "would be ignored by the matcher -- keeping %.4f. Use 1.0 to turn "
             "the coarse downscale off.", *smscale, this->shape_match_scale);
    }

    // Refine capture knobs (see the header). Bounds: a search under 5 px is
    // below the coarse quantisation and over 100 px is a different algorithm.
    double *srs = JFetch_NUMBER(root, "shape_roi_search");
    if (srs != NULL && *srs >= 5 && *srs <= 100) this->shape_roi_search = (int)*srs;
    else if (srs != NULL && *srs != 0) LOGE("shape_roi_search %.1f outside [5,100]; ignored", *srs);
    double *srp = JFetch_NUMBER(root, "shape_roi_prescale");
    if (srp != NULL && *srp > 0.1 && *srp < 1.0) this->shape_roi_prescale = (float)*srp;
    else if (srp != NULL && *srp != 0) LOGE("shape_roi_prescale %.3f outside (0.1,1); ignored", *srp);
    double *rsp = JFetch_NUMBER(root, "shape_roi_spacing");
    if (rsp != NULL) this->shape_roi_spacing = (float)*rsp;   // 0 off, <0 auto, >0 px
    // Trust -> judges (per-recipe opt-in; see the header).
    this->shape_trust_na = JFetch_TRUE(root, "shape_trust_na");
    double *trm = JFetch_NUMBER(root, "shape_trust_res_max");
    if (trm != NULL && *trm > 0) this->shape_trust_res_max = (float)*trm;
    double *tif = JFetch_NUMBER(root, "shape_trust_inl_frac");
    if (tif != NULL && *tif > 0 && *tif <= 1.0) this->shape_trust_inl_frac = (float)*tif;

    // line2Dup feature/pyramid tuning (all optional; defaults preserve behavior).
    double *snf = JFetch_NUMBER(root, "shape_num_features");
    if (snf != NULL && *snf >= 8) this->shape_num_features = (int)*snf;
    double *swk = JFetch_NUMBER(root, "shape_weak_thres");
    if (swk != NULL && *swk > 0) this->shape_weak_thres = (float)*swk;
    double *sst = JFetch_NUMBER(root, "shape_strong_thres");
    if (sst != NULL && *sst > 0) this->shape_strong_thres = (float)*sst;
    double *sbl = JFetch_NUMBER(root, "shape_blur");
    if (sbl != NULL && (int)*sbl >= 1) this->shape_blur = (int)*sbl | 1;  // odd kernel
    cJSON *spt = cJSON_GetObjectItem(root, "shape_pyramid_T");
    if (spt != NULL && cJSON_IsArray(spt) && cJSON_GetArraySize(spt) > 0)
    {
      std::vector<int> tv;
      cJSON *e = NULL;
      cJSON_ArrayForEach(e, spt)
        if (cJSON_IsNumber(e) && e->valueint > 0) tv.push_back(e->valueint);
      if (!tv.empty()) this->shape_pyramid_T = tv;
    }
    double *mmppn = JFetch_NUMBER(root, "mmpp");
    this->def_mmpp = (mmppn != NULL && *mmppn > 0) ? (float)*mmppn : 0.0f;

    // def_image_reg (registered pose of the part in the saved reference image).
    // Injected into the sub-feature by the def loader (it lives at def top level).
    this->has_reg = false;
    cJSON *reg = cJSON_GetObjectItem(root, "def_image_reg");
    if (reg != NULL && cJSON_IsObject(reg))
    {
      this->reg_center_mm.x = (float)JFetch_NUMBER_ex(reg, "cx", 0);
      this->reg_center_mm.y = (float)JFetch_NUMBER_ex(reg, "cy", 0);
      this->reg_angle_rad   = (float)JFetch_NUMBER_ex(reg, "angle", 0);
      cJSON *fl = cJSON_GetObjectItem(reg, "isFlipped");
      this->reg_flipped = (fl != NULL) && cJSON_IsTrue(fl);
      this->has_reg = true;
    }

    // Orientation matcher version: backward compatible (absent => v1).
    this->matching_version = 1;
    char *mv = (char *)JFetch(root, "matching_version", cJSON_String);
    if (mv != NULL && strcmp(mv, "v2") == 0)
      this->matching_version = 2;
    double *vmi = JFetch_NUMBER(root, "matching_v2_max_iter");
    if (vmi != NULL && *vmi >= 1) this->matching_v2_max_iter = (int)*vmi;
    double *vtl = JFetch_NUMBER(root, "matching_v2_tol_mm");
    if (vtl != NULL && *vtl > 0) this->matching_v2_tol_mm = (float)*vtl;

    // Locating-anchor morph (deformation correction). Default = mode 2
    // (similarity-base RBF): best at keeping caliper windows on deformed features,
    // and it falls back to the WLS similarity when anchors are too sparse. Opt out
    // per def with "wls_similarity" (mode 1) or "legacy"/"polar" (mode 0).
    this->morph_mode = 2;
    char *morphm = (char *)JFetch(root, "morph_mode", cJSON_String);
    if (morphm != NULL)
    {
      if (strcmp(morphm, "wls_similarity") == 0)
        this->morph_mode = 1;
      else if (strcmp(morphm, "legacy") == 0 || strcmp(morphm, "polar") == 0)
        this->morph_mode = 0;
      else if (strcmp(morphm, "tps") == 0)
        this->morph_mode = 2;
    }
    double *mtl2 = JFetch_NUMBER(root, "morph_tps_lambda");
    if (mtl2 != NULL && *mtl2 >= 0) this->morph_tps_lambda = (float)*mtl2;
    double *mal = JFetch_NUMBER(root, "morph_alpha");
    if (mal != NULL && *mal > 0 && *mal <= 1) this->morph_alpha = (float)*mal;
    double *mmi = JFetch_NUMBER(root, "morph_max_iter");
    if (mmi != NULL && *mmi >= 1) this->morph_max_iter = (int)*mmi;
    double *mtl = JFetch_NUMBER(root, "morph_tol_mm");
    if (mtl != NULL && *mtl > 0) this->morph_tol_mm = (float)*mtl;
    double *mok = JFetch_NUMBER(root, "morph_outlier_k");
    if (mok != NULL && *mok >= 0) this->morph_outlier_k = (float)*mok;
    double *mrg = JFetch_NUMBER(root, "morph_reg");
    if (mrg != NULL && *mrg >= 0) this->morph_reg = (float)*mrg;
    double *mma = JFetch_NUMBER(root, "morph_min_anchors");
    if (mma != NULL && *mma >= 0) this->morph_min_anchors = (int)*mma;

    void *target;
    int type = getDataFromJson(root, "matching_with_signature", &target);
    if (type == cJSON_False)
    {
      this->matching_without_signature = false;
    }

    single_result_area_ratio = -1;

    double *ratio = JFetch_NUMBER(root, "single_result_area_ratio");
    if (ratio != NULL)
    {
      this->single_result_area_ratio = (float)*ratio;
      LOGI("single_result_area_ratio:%f", this->single_result_area_ratio);
    }
  }

  cJSON *featureList = cJSON_GetObjectItem(root, "features");
  cJSON *inherentfeatureList = cJSON_GetObjectItem(root, "inherentfeatures");

  if (featureList == NULL)
  {
    LOGE("features array does not exists");
    return -1;
  }

  if (!cJSON_IsArray(featureList))
  {
    LOGE("features is not an array");
    return -1;
  }

  for (int i = 0; i < cJSON_GetArraySize(featureList); i++)
  {
    cJSON *feature = cJSON_GetArrayItem(featureList, i);
    const char *feature_type = JFetch_STRING(feature, "type");
    if (feature_type == NULL)
    {
      LOGE("feature[%d] has no type...", i);
      return -1;
    }

    if (strcmp(feature_type, "arc") == 0)
    {
      if (parse_arcData(feature) != 0)
      {
        LOGE("feature[%d] has error %s format", i, feature_type);
        return -1;
      }
    }
    else if (strcmp(feature_type, "line") == 0)
    {
      if (parse_lineData(feature) != 0)
      {
        LOGE("feature[%d] has error %s format", i, feature_type);
        return -1;
      }
    }
    else if (strcmp(feature_type, "aux_point") == 0)
    {

      if (parse_auxPointData(feature) != 0)
      {
        LOGE("feature[%d] has error %s format", i, feature_type);
        return -1;
      }
    }
    else if (strcmp(feature_type, "search_point") == 0)
    {

      if (parse_searchPointData(feature) != 0)
      {
        LOGE("feature[%d] has error %s format", i, feature_type);
        return -1;
      }
    }
    else if (strcmp(feature_type, "measure") == 0)
    {
      if (parse_judgeData(feature) != 0)
      {
        LOGE("feature[%d] has error %s format", i, feature_type);
        return -1;
      }
    }
    else if (strcmp(feature_type, "obj_detect") == 0)
    {
      if (parse_objDetectData(feature) != 0)
      {
        LOGE("feature[%d] has error %s format", i, feature_type);
        return -1;
      }
    }
    else if (strcmp(feature_type, "aux_line") == 0)
    {
      if (parse_auxLineData(feature) < 0)
      {
        LOGE("feature[%d] has error %s format", i, feature_type);
        return -1;
      }
    }
    else if (strcmp(feature_type, "measure_calc") == 0)
    {
      LOGE("TODO: feature[%d] feature[%d] ", i, feature_type);
      return -1;
    }
    else
    {
      LOGE("feature[%d] has unknown type:[%s]", i, feature_type);
      return -1;
    }
  }

  // AUX LINES: give each one a DEF-FRAME p0/p1 from the def positions of the
  // two points it goes through. The located line is built at run time from the
  // located points (TreeExecution); this static copy exists for the one
  // consumer that reads a line's def geometry rather than its report --
  // ParseMainVector(def_sp), which turns a search point's angleDeg into a
  // search direction before anything is located. Without it a search point
  // following an aux line would get a NaN direction. Best effort: a ref that
  // has no def position (an aux_point crossing two lines is resolved from the
  // def lines; anything else is left at 0,0 and the search point reports NA).
  {
    auto defPointOf = [&](int fid, acv_XY *out) -> bool {
      for (auto &sp : searchPointList)
        if (sp.id == fid) { *out = sp.data.anglefollow.position; return true; }
      for (auto &c : featureCircleList)
        if (c.id == fid) { *out = acvCircumcenter(c.pt1, c.pt2, c.pt3); return std::isfinite(out->x) && std::isfinite(out->y); }
      for (auto &ap : auxPointList)
        if (ap.id == fid)
        {
          if (ap.subtype == featureDef_auxPoint::centre)
          {
            for (auto &c : featureCircleList)
              if (c.id == ap.data.centre.obj1_id) { *out = acvCircumcenter(c.pt1, c.pt2, c.pt3); return std::isfinite(out->x) && std::isfinite(out->y); }
            return false;
          }
          const featureDef_line *l1 = NULL, *l2 = NULL;
          for (auto &l : featureLineList) { if (l.id == ap.data.lineCross.line1_id) l1 = &l; if (l.id == ap.data.lineCross.line2_id) l2 = &l; }
          if (!l1 || !l2) return false;
          *out = acvIntersectPoint(l1->p0, l1->p1, l2->p0, l2->p1);
          return std::isfinite(out->x) && std::isfinite(out->y);
        }
      return false;
    };
    // Two passes, so an aux line through an aux_point that crosses another
    // aux line still resolves (the first pass fills the inner one's p0/p1).
    for (int pass = 0; pass < 2; pass++)
      for (auto &l : featureLineList)
      {
        if (l.aux_pt1_id < 0 || l.aux_pt2_id < 0) continue;
        acv_XY a, b;
        if (defPointOf(l.aux_pt1_id, &a) && defPointOf(l.aux_pt2_id, &b)) { l.p0 = a; l.p1 = b; }
      }
  }

  for (int j = 0; j < searchPointList.size(); j++)
  {
    acv_XY pos = searchPointList[j].data.anglefollow.position;
    acv_XY vec = ParseMainVector(&searchPointList[j]);
    LOGV("XY:%f %f", vec.x, vec.y);
    vec = acvVecNormal(vec);
    LOGV("XY:%f %f", vec.x, vec.y);
    // Corner anchors constrain both axes (w_minor = weight); edge anchors only
    // along their search normal (w_minor = 0). Used by the TPS morph (mode 2).
    float wmin = searchPointList[j].data.anglefollow.anchor_corner ? 1.0f : 0.0f;
    cm.add(pos, pos, vec, 1.0f, wmin);
  }


  if (inherentfeatureList == NULL)
  {
    LOGE("inherentfeatures does not exists");
    return -1;
  }

  for (int i = 0; i < cJSON_GetArraySize(inherentfeatureList); i++)
  {
    cJSON *feature = cJSON_GetArrayItem(inherentfeatureList, i);
    const char *feature_type = JFetch_STRING(feature, "type");
    if (feature_type == NULL)
    {
      LOGE("feature[%d] has no type...", i);
      return -1;
    }
    if (strcmp(feature_type, "sign360") == 0)
    {
      if (parse_sign360(feature) != 0)
      {
        LOGE("feature[%d] has error %s format", i, feature_type);
        return -1;
      }
    }
    else if (strcmp(feature_type, "aux_point") == 0)
    {
      if (parse_auxPointData(feature) != 0)
      {
        LOGE("feature[%d] has error %s format", i, feature_type);
        return -1;
      }
    }
    else if (strcmp(feature_type, "aux_line") == 0)
    {
      // Two-point lines parse; the inherent orientation entry is skipped (1).
      if (parse_auxLineData(feature) < 0)
      {
        LOGE("feature[%d] has error %s format", i, feature_type);
        return -1;
      }
    }
    else if (strcmp(feature_type, "sbm_info") == 0)
    {
      // The trained line2Dup feature set, stored beside the sig360 signature
      // because they are the same KIND of thing: the trained representation of
      // this part, one per locator. Carried as "shape_cache" so the existing
      // loader and its fingerprint check are reused unchanged.
      //
      // Overrides the legacy top-level __shape_cache when both are present,
      // which is what makes a migration a one-way move rather than a state
      // where two copies can disagree.
      cJSON *sc = cJSON_GetObjectItem(feature, "shape_cache");
      if (sc != NULL && cJSON_IsObject(sc))
      {
        this->shape_cache_in = sc;
        LOGI("[shape] cache read from inherentfeatures @__SBM_INFO__");
      }
      else
      {
        // Present but empty is not an error -- a def may carry the entry as a
        // placeholder before anything has been trained into it.
        LOGW("[shape] @__SBM_INFO__ carries no shape_cache object");
      }

      // The authored feature-extraction regions belong here too: nothing but
      // the shape locator reads them, and they are the same KIND of thing as
      // the cache above -- this locator's description of this part.
      //
      // READER FIRST. The WebUI still writes them at the featureSet root, and
      // must keep doing so until every machine sharing the def folder runs a
      // core that can read this placement. inherentfeatures is a closed
      // vocabulary and a def an older core cannot parse does not lose a field,
      // it fails entirely -- which is the loc_include incident recorded at the
      // legacy __shape_cache read above. Accepting both costs one branch.
      // ROI refine points belong with them, for the same reason and by the
      // same test: nothing reads them at RUN time. A def that carries its own
      // ROI windows locates without ever looking at this list -- measured, the
      // report came back identical to the last digit with the key deleted. What
      // they are is the operator's answer to "which points should the refiner
      // use", kept so that pressing 生成特徵點 freezes the same choice again
      // instead of falling back to auto-selection. That is an input to the next
      // extraction, exactly like the regions below, and it was the only one of
      // the three still sitting at the featureSet root.
      cJSON *rp = cJSON_GetObjectItem(feature, "roi_refine_points");
      if (rp != NULL && cJSON_IsArray(rp))
      {
        this->roi_pts_mm.clear();
        cJSON *pt = NULL;
        cJSON_ArrayForEach(pt, rp)
        {
          cJSON *jx = cJSON_GetObjectItem(pt, "x"), *jy = cJSON_GetObjectItem(pt, "y");
          if (cJSON_IsNumber(jx) && cJSON_IsNumber(jy))
            this->roi_pts_mm.push_back(acv_XY((float)jx->valuedouble, (float)jy->valuedouble));
        }
        this->roi_pts_set = true;
        LOGI("[shape] roi_refine_points read from @__SBM_INFO__ (%d pts)",
             (int)this->roi_pts_mm.size());
      }

      cJSON *li = cJSON_GetObjectItem(feature, "localization_include");
      cJSON *le = cJSON_GetObjectItem(feature, "localization_exclude");
      if (li != NULL && cJSON_IsArray(li))
      {
        parse_poly_array(li, this->loc_incl_mm);
        LOGI("[shape] localization_include read from @__SBM_INFO__ (%d polys)",
             (int)this->loc_incl_mm.size());
      }
      if (le != NULL && cJSON_IsArray(le))
      {
        parse_poly_array(le, this->loc_excl_mm);
        LOGI("[shape] localization_exclude read from @__SBM_INFO__ (%d polys)",
             (int)this->loc_excl_mm.size());
      }
    }
    else
    {
      LOGE("feature[%d] has unknown type:[%s]", i, feature_type);
      return -1;
    }
  }

  {
    for (int i = 0; i < featureLineList.size(); i++)
    {
      LOGV("featureLineList[%d]:%s", i, featureLineList[i].name);
    }
    for (int i = 0; i < featureCircleList.size(); i++)
    {
      LOGV("featureCircleList[%d]:%s", i, featureCircleList[i].name);
    }
    /*for(int i=0;i<judgeList.size();i++)
    {
      LOGV("judgeList[%d]:%s  OBJ1:%s, OBJ2:%s type:%d",i,judgeList[i].name,judgeList[i].OBJ1,judgeList[i].OBJ2,judgeList[i].measure_type);
      LOGV("-val:%f  margin:%f",judgeList[i].targetVal,judgeList[i].targetVal_margin);
    }*/
  }

  if (this->locating_engine != 1 &&
      this->matching_without_signature && feature_signature.signature_data.size() == 0)
  {
    LOGE("No signature data");
    return -1;
  }

  // Detect cycles in the search_point anglefollow target_id graph. A search_point
  // whose ref chain loops back on itself drives the matching pipeline into an
  // unbounded follow that SIGSEGVs. Direct self-refs are already rejected at
  // parse time (parse_searchPointData); this catches multi-node cycles
  // (A->B->A, longer rings).
  for (size_t i = 0; i < searchPointList.size(); i++)
  {
    if (searchPointList[i].subtype != featureDef_searchPoint::anglefollow) continue;
    int cur = searchPointList[i].data.anglefollow.target_id;
    for (int hops = 0; hops < (int)searchPointList.size() + 1 && cur >= 0; hops++)
    {
      if (cur == searchPointList[i].id)
      {
        LOGE("parse_jobj: search_point id:%d ref chain forms a cycle (rejected)",
             searchPointList[i].id);
        return -1;
      }
      int nxt = -1;
      for (size_t j = 0; j < searchPointList.size(); j++)
      {
        if (searchPointList[j].id == cur &&
            searchPointList[j].subtype == featureDef_searchPoint::anglefollow)
        {
          nxt = searchPointList[j].data.anglefollow.target_id;
          break;
        }
      }
      cur = nxt;
    }
  }

  // CONTOUR-MODE FEATURES CANNOT BE MEASURED UNDER THE SHAPE LOCATOR.
  //
  // A line or circle with locating == 0 (which is the DEFAULT, so every def
  // written before caliper mode existed) is measured by walking `edge_grid` --
  // the contour grid built in FeatureMatching by
  // extractLabeledContourDataToContourGrid, from acv_LabeledData. The shape
  // path returns at FeatureMatching's `if (locating_engine == 1 && shape_ready)
  // return FeatureMatching_shape();` long before that, so the grid is never
  // filled. It is a class member, so the call still compiles and still runs --
  // against an EMPTY grid.
  //
  // Nothing said so. The def loaded, the part located, and those features
  // simply produced nothing, which on screen is indistinguishable from a part
  // the features could not find. This does not fix that; it makes it visible,
  // by name, once at load, which is the prerequisite for deciding what to do
  // about it (converting them to caliper mode is the direction under
  // discussion -- see cal_length's sentinel, which already falls back to
  // initMatchingMargin, the contour search depth).
  //
  // Deliberately NOT a hard failure: a def in this state has been running and
  // refusing it outright would stop a machine over a diagnosis. Loud, named,
  // and every time the def loads.
  if (this->locating_engine == 1)
  {
    int nBad = 0;
    char names[240]; names[0] = 0;
    auto note = [&](const char *nm, int id) {
      nBad++;
      if (strlen(names) > sizeof(names) - 40) return;
      char one[48];
      snprintf(one, sizeof(one), "%s%s(id %d)", names[0] ? ", " : "",
               (nm && nm[0]) ? nm : "unnamed", id);
      strncat(names, one, sizeof(names) - strlen(names) - 1);
    };
    for (size_t i = 0; i < featureLineList.size(); i++)
      if (featureLineList[i].locating != 1 && featureLineList[i].aux_pt1_id < 0) note(featureLineList[i].name, featureLineList[i].id);
    for (size_t i = 0; i < featureCircleList.size(); i++)
      if (featureCircleList[i].locating != 1) note(featureCircleList[i].name, featureCircleList[i].id);
    if (nBad > 0)
      LOGE_EVERY_N(100, "[shape] %d feature(s) use CONTOUR locating and cannot be measured by "
           "the shape locator -- they will report nothing, silently: %s%s. "
           "Contour needs the labeled-contour grid, which only the sig360 path "
           "builds. Set locating=1 (caliper) on them, or run this def on "
           "sig360.", nBad, names, (nBad > 8) ? ", ..." : "");
  }

  // Train the shape-based localizer from the <base>.png sidecar. On failure we
  // log and leave shape_ready=false so FeatureMatching falls back to sig360.
  if (this->locating_engine == 1)
  {
    int rc = trainShapeMatcher();
    // Remembered, not just logged. A def with no features locates nothing, and
    // "no candidate" on screen would send somebody hunting a lighting or
    // threshold problem that is not there. The reason travels with the report.
    shape_untrained_reason[0] = 0; shape_untrained_code[0] = 0;
    if (rc == -2)
    {
      snprintf(shape_untrained_code, sizeof(shape_untrained_code), "untrained");
      snprintf(shape_untrained_reason, sizeof(shape_untrained_reason),
               "SBM features not trained (sig360 fallback in use) -- open the "
               "SBM studio, press generate, and save");
      LOGW_EVERY_N(50, "[shape] %s (1 line in 50)", shape_untrained_reason);
    }
    else if (rc != 0)
    {
      snprintf(shape_untrained_code, sizeof(shape_untrained_code), "train_failed");
      snprintf(shape_untrained_reason, sizeof(shape_untrained_reason),
               "SBM training failed (sig360 fallback in use)");
      LOGW("[shape] %s", shape_untrained_reason);
    }
    liteLocator.reset(); shape_lite_reason[0] = 0;
    if (rc == 0 && shape_lite_want) trainLiteLocator();
  }

  return 0;
}

int FeatureManager_sig360_circle_line::reload(const char *json_str)
{
  if (root)
  {
    cJSON_Delete(root);
  }
  featureCircleList.resize(0);
  featureLineList.resize(0);
  judgeList.resize(0);

  auxPointList.resize(0);
  searchPointList.resize(0);

  feature_signature.RESET(0);

  root = cJSON_Parse(json_str);
  if (root == NULL)
  {
    LOGE("cJSON parse failed");
    return -1;
  }
  int ret_err = parse_jobj();
  if (ret_err != 0)
  {
    featureCircleList.resize(0);
    featureLineList.resize(0);
    feature_signature.RESET(0);
    reload("");
    return -2;
  }
  return 0;
}


const FeatureReport *FeatureManager_sig360_circle_line::GetReport()
{
  report.type = FeatureReport::sig360_circle_line;
  //report.error = FeatureReport_sig360_circle_line::NONE;
  report.data.sig360_circle_line.reports = &reports;
  return &report;
}

void FeatureManager_sig360_circle_line::ClearReport()
{

  report.data.sig360_circle_line.error = FeatureReport_ERROR::NONE;
  report.data.sig360_circle_line.region_dropped = 0;
  auto &LOC = report.data.sig360_circle_line.locate;
  LOC.best = NAN; LOC.thres = NAN; LOC.candidates = 0; LOC.reason[0] = 0; LOC.code[0] = 0;
  reports.resize(0);
  report.data.sig360_circle_line.reports = &reports;
  FeatureManager_binary_processing::ClearReport();

  // Was: LOGI("bacpac:<%p>  report.type:%p", ...) -- two heap addresses, 48
  // times a run. An address means nothing once the process has exited, which
  // is when this log is read. Whether a bacpac is attached is the only part
  // that was ever legible, and it belongs with the other per-clear state.
  LOGI("sig360 report cleared (bacpac %s)", bacpac ? "attached" : "none");
}


bool ptInfo_tmp_comp(const ContourFetch::ptInfo &a, const ContourFetch::ptInfo &b)
{
  return a.tmp < b.tmp;
}

const acv_LineFit lf_zero = {};
const FeatureReport_lineReport lr_NA = {line : lf_zero, status : FeatureReport_sig360_circle_line_single::STATUS_NA};

bool drawDraw = false;


int ptInfoFind(vector<ContourFetch::contourMatchSec> &ptGs,int mixedIdx,edgeTracking &eT,ContourFetch::ptInfo *ret_pt0)
{
  ContourFetch::contourMatchSec singPt;
  for(int i=0;i<ptGs.size();i++)
  {
    if(mixedIdx>=ptGs[i].section.size())
    {
      mixedIdx-=ptGs[i].section.size();
      continue;
    }
    // LOGI("ptGs[%d].section.size():%d>>>mixedIdx:%d",i,ptGs[i].section.size(),mixedIdx);
    singPt.dist=ptGs[i].dist;
    singPt.sigma=ptGs[i].sigma;
    singPt.contourIdx=ptGs[i].contourIdx;

    ContourFetch::ptInfo tarPt = ptGs[i].section[mixedIdx];
    int span=2;
    
    // LOGI("%d<=j<=%d   size:%d",mixedIdx-span,(mixedIdx+span+1 ),ptGs[i].section.size());
    for(int j=mixedIdx-span; 
      (j<(mixedIdx+span+1 )) && (j<(int)ptGs[i].section.size())   ;
      j++)
    {
      if(j<0)j=0;
      
      singPt.section.push_back(ptGs[i].section[j]);
    }
    
    eT.initTracking(singPt, 0);

    acv_XY ptSum={0};

    for(int j=0;j<singPt.section.size();j++)
    {
      acv_XY pt=singPt.section[j].pt;
      ptSum=acvVecAdd(ptSum,pt);
    }
    ptSum=acvVecMult(ptSum,1.0/singPt.section.size());



    if(ret_pt0)
    {
      tarPt.pt=ptSum;
      *ret_pt0=tarPt;
    }
    return 0;
  }
  return -1;
}

// void ComputeConvexHull(const acv_XY *polygon,const int L,std::vector<int> &ret_chIdxs);

int vertex_touch_searching(acv_Line line_cand,vector<ContourFetch::contourMatchSec> &ptGs,edgeTracking &eT,float flip,acv_Line *retLineMax,acv_XY *pt0,acv_XY *pt1)
{

  // LOGI("vertex_touch_searching  m_sections.size():%d",ptGs.size());
  // LOGI(">>line_vec>>%f,%f",line_cand.line_vec.x,line_cand.line_vec.y);


  acv_XY edgeVec=acvVecNormal(line_cand.line_vec);


  // LOGI(">edgeVec>>>%f,%f",edgeVec.x,edgeVec.y);

  float minDist=999999;
  int minDistIdx=-1;
  vector<acv_XY> pts;
  for(ContourFetch::contourMatchSec &sec:ptGs)
  {
     
    // LOGI("-----------");
    for(ContourFetch::ptInfo &pt:sec.section)
    {
      pts.push_back(pt.pt);
      // pt.
      acv_XY vec= acvVecSub(pt.pt,line_cand.line_anchor);
      float dist = acv2DDotProduct(vec,edgeVec)*flip;
      if(minDist>dist)
      {
        minDist=dist;
        minDistIdx=pts.size()-1;
      }
    }
  }
  std::vector<int> ret_chIdxs;
  //the following ComputeConvexHull is not a saft algo, that is, if the init stating point is not on convex surface
  //it will give false result
  //minDistIdx is the closest point to the target line, that is, the minDistIdx means it has to be on the ConvexHull point
  ComputeConvexHull(&pts[0],pts.size(),minDistIdx,ret_chIdxs);
  
  int maxDist=5;
  int maxDistIdxsIdx=-1;
  for(int i=0;i<ret_chIdxs.size();i++)
  {
    acv_XY pt0=pts[ret_chIdxs[i]];
    int nxti=i+1;
    if(nxti>=ret_chIdxs.size())
      nxti-=ret_chIdxs.size();

    acv_XY pt1=pts[ret_chIdxs[nxti]];
    acv_XY vec=acvVecSub(pt1,pt0);

    float dotP=acv2DDotProduct(vec, line_cand.line_vec);
    if(dotP*flip<0)
    {
      continue;
    }
    float dist = acvDistance(pt0,pt1);

    // LOGI("pt0:%f,%f  %f,%f  dotP:%f",pt0.x,pt0.y,  pt1.x,pt1.y,dotP);
    // LOGI("[%d~%d ]  dist:%f",ret_chIdxs[i],ret_chIdxs[nxti],dist);
    if(maxDist<dist)
    {
      maxDist=dist;
      maxDistIdxsIdx=i;
    }
  }



  if(maxDistIdxsIdx==-1)
  {
    return -1;
  }


  ContourFetch::ptInfo pti0,pti1;
  ptInfoFind(ptGs,ret_chIdxs[maxDistIdxsIdx],eT,&pti0);
  
  int nxti=maxDistIdxsIdx+1;
  if(nxti>=ret_chIdxs.size())
  {
    nxti-=ret_chIdxs.size();
  }
  ptInfoFind(ptGs,ret_chIdxs[nxti],eT,&pti1);

  LOGI("pti>>>:%f,%f  %f,%f  ",pti0.pt.x,pti0.pt.y, pti1.pt.x,pti1.pt.y);

  if(pt0)
  {
    *pt0=pti0.pt;
  }
  if(pt1)
  {
    *pt1=pti1.pt;
  }
  if(retLineMax)
  {
    retLineMax->line_anchor=pti0.pt;
    retLineMax->line_vec=acvVecMult(acvVecSub(pti1.pt,pti0.pt),flip);
  }

  return 0;
}

FeatureReport_lineReport SingleMatching_line(featureDef_line *line, edgeTracking &eT, float ppmm,
                                             acv_Line line_cand, ContourFetch &edge_grid, float flip_f,
                                             vector<ContourFetch::ptInfo> &tmp_points, vector<ContourFetch::contourMatchSec> &m_sections)
{
  line->tmp_pt.clear();
  float sigma;
  int mult = 100;

  acv_XY target_vec = {0};
  tmp_points.resize(0);

  // Apply distortion remove on init line candidate anchor(line 2335 Sig360_cir_lin..)
  // The init line candidate based on labeled image point scanning(5 init dots) and the labeled img is pre-distortion removal
  // Also, the point info in Contour grid are post-distortion removal. So the region will be misaligned.
  // So the solution is to apply acvVecRadialDistortionRemove for the init line_cand, that will compensate the problem.
  // Ideally, the line vector and region width should be compensated as well, but.... if the lens is really that bad, you better find a really good reason to use that.

  // bacpac->sampler->img2ideal(&line_cand.line_anchor);

  float MatchingMarginX = line->MatchingMarginX;
  float initMatchingMargin = line->initMatchingMargin;
  // {
  //   mult=MatchingMarginX;
  //   acvDrawLine(originalImage,
  //     line_cand.line_anchor.x-mult*line_cand.line_vec.x,
  //     line_cand.line_anchor.y-mult*line_cand.line_vec.y,
  //     line_cand.line_anchor.x+mult*line_cand.line_vec.x,
  //     line_cand.line_anchor.y+mult*line_cand.line_vec.y,
  //     20,255,128);
  // }
  float lineCurvatureMax=line->vertex_touch_searching?10 :0.15;
  float cosSim=line->vertex_touch_searching?0.3 :0.9;
  edge_grid.getContourPointsWithInLineContour(line_cand,
                                              MatchingMarginX,

                                              //HACK:Kinda hack... the initial Margin is for initial keypoints search,
                                              //But since we get the cadidate line already, no need for huge Margin
                                              initMatchingMargin,
                                              flip_f, m_sections,
                                              lineCurvatureMax,
                                              cosSim);

  if (m_sections.size() == 0)
  { //No match... FAIL
    LOGI("Not able to find matching contour");
    FeatureReport_lineReport lr = lr_NA;
    lr.def = line;
    return lr;
  }


  if(line->vertex_touch_searching)
  {
    acv_Line retLine;
    acv_XY pt0,pt1;

    if(vertex_touch_searching(line_cand,m_sections,eT,flip_f,&retLine,&pt0,&pt1)==0)
    {


      acv_LineFit lf = {};
      lf.line = retLine;
      lf.matching_pts = 2;
      lf.s = 1;
      FeatureReport_lineReport lr;
      // lr.rough_RMSE=rRMSE;
      // lr.rough_MAX=rMAX;
      // lr.rough_MIN=rMIN;
      lr.line = lf;
      lr.def = line;
      // lr.line.end_pt1 = pt0;
      // lr.line.end_pt2 = pt1;
      
      lr.line.end_pt1 = acvClosestPointOnLine(line->p0, retLine);
      lr.line.end_pt2 = acvClosestPointOnLine(line->p1, retLine);
      lr.status=FeatureReport_sig360_circle_line_single::STATUS_SUCCESS;
      return lr;
    }
    else
    {


      LOGI("MatchingMarginX:%f ,initMatchingMargin:%f",MatchingMarginX);
      FeatureReport_lineReport lr = lr_NA;
      lr.def = line;
      return lr;
    }
  }

  float section_sigma_thres = 9999; //m_sections[0].sigma + 3;
  vector<ContourFetch::ptInfo> &s_points = tmp_points;
  {
    s_points.resize(0);
    //for (int k = 0; k < m_sections.size(); k++)

    float minFactor = 9999999;
    for (int tk = 0; tk < m_sections.size(); tk++)
    {
      float factor = m_sections[tk].dist;
      // if(flip_f<0)factor*=-1;
      // factor+=(m_sections[tk].sigma/100);

      // LOGI("Sec,%f   f:%f",m_sections[tk].dist,factor);

      if (minFactor > factor)
      {
        minFactor = factor;
      }
    }

    // LOGI("minFactor:%f",minFactor);
    for (int tk = 0; tk < m_sections.size(); tk++)
    {

      float factor = m_sections[tk].dist;
      // if(flip_f<0)factor*=-1;

      if (minFactor < factor) //only use the min one
      {
        m_sections[tk].section.clear();
      }
    }

    // LOGI(">>>>>");

    for (int k = 0; k < m_sections.size(); k++)
    {
      eT.initTracking(m_sections[k], 0);
      // for(int m=0;m<m_sections[k].section.size();m++)
      // {
      //   LOGI("a:%d:%f,%f>",m,m_sections[k].section[m].pt.x,m_sections[k].section[m].pt.y);
      // }
      if (m_sections[k].sigma > section_sigma_thres)
        continue;

      float dEnd = (float)MatchingMarginX * 0.8;
      float fEdge = dEnd * 3 / 5;
      float fEdgeMargin = dEnd - fEdge;
      float closestDist = 9999;
      for (int i = 0; i < m_sections[k].section.size(); i++) //edge off
      {

        acv_XY ptOnCandLine = acvClosestPointOnLine(m_sections[k].section[i].pt, line_cand);
        float distance = acvDistance(ptOnCandLine, line_cand.line_anchor);

        float fadeOutIdx = 1; //(float)i/downCount;
        float ratio;
        if (distance < fEdge)
        {
          fadeOutIdx = 0;
          ratio = 1;
        }
        else
        {
          fadeOutIdx = (distance - fEdge) / fEdgeMargin;
          if (fadeOutIdx > 1)
            fadeOutIdx = 1;
        }
        ratio = (1 + cos(fadeOutIdx * M_PI)) / 2;
        // printf("%4.2f ",ratio);
        // float ratio = 1-fadeOutIdx;
        m_sections[k].section[i].edgeRsp *= ratio;
      }

      for (auto ptInfo : m_sections[k].section)
      {
        s_points.push_back(ptInfo);
      }
    }
  }

  // if (drawDraw)
  //   for (int i = 0; i < m_sections.size(); i++)
  //   {

  //     LOGI("[%d]=================", i);
  //     for (int j = 0; j < m_sections[i].section.size(); j++)
  //     {
  //       acv_XY pt = m_sections[i].section[j].pt;
  //       // LOGI("[%d]:%.2f %.2f",j,pt.x,pt.y);

  //       originalImage->CVector[(int)pt.y][(int)pt.x * 3 + 1] = 255;
  //     }
  //   }

  if (s_points.size() > 10 && false)
  {
    acv_XY lineNormal = {-line_cand.line_vec.y, line_cand.line_vec.x};

    int sptL = s_points.size();

    float minS_pts = 0;
    float minSigma = 99999;

    int sampleL = s_points.size() / 10 + 3;
    if (sampleL > s_points.size())
    {
      sampleL = s_points.size() / 10;
    }
    if (sampleL > 20)
    {
      sampleL = 20;
    }
    for (int m = 0; m < 17; m++) //RANSAC find a good starting line
    {
      for (int k = 0; k < sampleL; k++) //Shuffle in
      {
        int idx2Swap = (rand() % (s_points.size() - k)) + k;

        ContourFetch::ptInfo tmp_pt = s_points[k];
        s_points[k] = s_points[idx2Swap];
        s_points[idx2Swap] = tmp_pt;
        //s_points[j].edgeRsp=1;
      }

      acv_Line tmp_line;
      acvFitLine(
          &(s_points[0].pt), sizeof(ContourFetch::ptInfo),
          &(s_points[0].edgeRsp), sizeof(ContourFetch::ptInfo), sampleL, &tmp_line, &sigma);

      int sigma_count = 0;
      float sigma_sum = 0;
      for (int i = 0; i < s_points.size(); i++)
      {
        float diff = acvDistance_Signed(tmp_line, s_points[i].pt);
        float abs_diff = (diff < 0) ? -diff : diff;
        // if (abs_diff > 5)
        // {
        //   //s_points[j].edgeRsp=0;
        //   continue;
        // }
        sigma_count++;
        sigma_sum += diff * diff;
      }
      sigma_sum = sqrt(sigma_sum / sigma_count);
      if (minSigma > sigma_sum)
      {
        minS_pts = sigma_count;
        minSigma = sigma_sum;
        line_cand = tmp_line;
        //LOGI("minSigma:%f",minSigma);
      }
    }

    int usable_L = 0;
    for (int k = 0; k < 2; k++)
    {
      usable_L = 0;
      if (s_points.size() == 0)
      {
        usable_L = 0;
        FeatureReport_lineReport lr = lr_NA;
        lr.def = line;
        return lr;
      }

      for (int n = 0; n < s_points.size(); n++)
      {
        float dist = acvDistance_Signed(line_cand, s_points[n].pt);
        if (dist < 0)
          dist = -dist;
        s_points[n].tmp = dist;
        //s_points[i].edgeRsp=1;
      }

      std::sort(s_points.begin(), s_points.end(), ptInfo_tmp_comp); //
      // LOGI("distThres:%f",s_points[s_points.size()*2 / 3].tmp);
      float distThres = s_points[s_points.size() * 2 / 3].tmp + 3;

      // float distThres = s_points[s_points.size() / 3].tmp*1.1;
      LOGV("sort finish size:%d, distThres:%f", s_points.size(), distThres);

      usable_L = s_points.size();

      //usable_L=usable_L*10/11;//back off
      LOGV("usable_L:%d/%d  minSigma:%f=>%f",
           usable_L, s_points.size(),
           s_points[usable_L - 1].tmp, distThres);
      float sigma;
      acvFitLine(
          &(s_points[0].pt), sizeof(ContourFetch::ptInfo),
          &(s_points[0].edgeRsp), sizeof(ContourFetch::ptInfo),
          usable_L, &line_cand, &sigma);
      if (1)
      {

        s_points.resize(0);
        for (int k = 0; k < m_sections.size(); k++)
        {
          float newSigma = 0;
          for (auto ptInfo : m_sections[k].section)
          {
            float dist = acvDistance(line_cand, ptInfo.pt);
            newSigma += dist * dist;
          }
          m_sections[k].sigma = newSigma = sqrt(newSigma / m_sections[k].section.size());

          if (newSigma > section_sigma_thres)
            continue;
          for (auto ptInfo : m_sections[k].section)
          {
            float dist = acvDistance(line_cand, ptInfo.pt);
            ptInfo.tmp = dist;
            s_points.push_back(ptInfo);
          }
        }

        float pdistThres = -1;
        for (int n = 0; n < s_points.size(); n++) //forward pass to link slow diviating points
        {
          s_points[n].curvature = 0;
          //this time curvature marks as consider flag for final line matching
          if (s_points[n].tmp < distThres)
          {
            pdistThres = s_points[n].tmp;
            s_points[n].curvature = 1;
            continue;
          }
          if (pdistThres == -1)
          {
            continue;
          }
          if (s_points[n].tmp > 2 * distThres) //If the diviation is too much still mark it as ignore
          {
            pdistThres = -1;
            continue;
          }

          //The distance is above the distThres
          float diff = pdistThres - s_points[n].tmp;
          if (diff < 0)
            diff = -diff;
          if (diff < distThres / 5)
          {
            pdistThres = s_points[n].tmp;
            s_points[n].curvature = 0.5;
            continue;
          }

          //The difference is too much mark ignore
          pdistThres = -1;
          continue;
        }

        pdistThres = -1;
        for (int n = s_points.size() - 1; n >= 0; n--) //backward pass to link slow diviating points
        {
          //this time curvature marks as weight weight for final line matching
          if (s_points[n].curvature == 1)
          {
            pdistThres = s_points[n].tmp;
            continue;
          }
          if (pdistThres == -1)
          {
            continue;
          }
          if (s_points[n].tmp > 2 * distThres) //If the diviation is too much still mark it as ignore
          {
            pdistThres = -1;
            continue;
          }

          //The distance is above the distThres
          float diff = pdistThres - s_points[n].tmp;
          if (diff < 0)
            diff = -diff;
          if (diff < distThres / 5)
          {
            pdistThres = s_points[n].tmp;
            s_points[n].curvature = 0.5;
            continue;
          }
          //The difference is too much mark ignore
          pdistThres = -1;
          continue;
        }

        for (int n = 0; n < s_points.size(); n++) //remove edgeRsp if the consideration weight is zero
        {

          s_points[n].edgeRsp *= s_points[n].curvature;
        }

        acvFitLine(
            &(s_points[0].pt), sizeof(ContourFetch::ptInfo),
            &(s_points[0].edgeRsp), sizeof(ContourFetch::ptInfo),
            s_points.size(), &line_cand, &sigma);
      }
    }

    if (usable_L == 0)
    {
      FeatureReport_lineReport lr = lr_NA;
      lr.def = line;
      return lr;
    }
  }
  else
  {
    acvFitLine(
        &(s_points[0].pt), sizeof(ContourFetch::ptInfo),
        &(s_points[0].edgeRsp), sizeof(ContourFetch::ptInfo),
        s_points.size(), &line_cand, &sigma);
  }

  /*acvDrawLine(buff_,
          line_cand.line_anchor.x-mult*line_cand.line_vec.x,
          line_cand.line_anchor.y-mult*line_cand.line_vec.y,
          line_cand.line_anchor.x+mult*line_cand.line_vec.x,
          line_cand.line_anchor.y+mult*line_cand.line_vec.y,
          20,255,128);*/

  if (acv2DDotProduct(line_cand.line_vec, target_vec) < 0)
  {
    LOGV("VEC INV::::");
    line_cand.line_vec = acvVecMult(line_cand.line_vec, -1);
  }

  // line_cand.line_anchor.x+=line_cand.line_vec.x;
  // line_cand.line_anchor.y+=line_cand.line_vec.y;
  // LOGI("L=%d===anchor:%f,%f vec:%f,%f ,sigma:%f target_vec:%f,%f,", j,
  //      line_cand.line_anchor.x,
  //      line_cand.line_anchor.y,
  //      line_cand.line_vec.x,
  //      line_cand.line_vec.y,
  //      sigma,
  //      target_vec.x, target_vec.y);

  float rMIN, rMAX, rRMSE;
  roughness(s_points, 5, &rMIN, &rMAX, &rRMSE);

  LOGI("L===anchor:%f,%f vec:%f,%f ,sigma:%f rMin:%f rMax:%f rRMSE:%f",

       line_cand.line_anchor.x,
       line_cand.line_anchor.y,
       line_cand.line_vec.x,
       line_cand.line_vec.y,
       sigma,
       rMIN, rMAX, rRMSE);
  acv_LineFit lf = {};
  lf.line = line_cand;
  lf.matching_pts = s_points.size();
  lf.s = sigma;
  FeatureReport_lineReport lr;
  // lr.rough_RMSE=rRMSE;
  // lr.rough_MAX=rMAX;
  // lr.rough_MIN=rMIN;
  lr.line = lf;
  lr.def = line;
  lr.line.end_pt1 = acvClosestPointOnLine(line->p0, line_cand);
  lr.line.end_pt2 = acvClosestPointOnLine(line->p1, line_cand);
  if (lf.matching_pts < 5)
  {
    lr.status = FeatureReport_sig360_circle_line_single::STATUS_NA;
  }
  else
  {
    for (auto ptInfo : s_points)
    {
      line->tmp_pt.push_back(ptInfo);
    }
    lr.status = FeatureReport_sig360_circle_line_single::STATUS_SUCCESS;
  }

  return lr;
}

#define TYPE_JUMP(type, ptr, jump) (*(type *)(((unsigned char *)ptr) + jump))

float CrossProduct(acv_XY p1, acv_XY p2, acv_XY p3)
{
  acv_XY v1 = (acvVecSub(p2, p1));
  acv_XY v2 = (acvVecSub(p2, p3));

  return acv2DCrossProduct(v1, v2);
}

float CrossProduct_norm(acv_XY p1, acv_XY p2, acv_XY p3)
{
  acv_XY v1 = acvVecNormalize(acvVecSub(p2, p1));
  acv_XY v2 = acvVecNormalize(acvVecSub(p2, p3));

  return acv2DCrossProduct(v1, v2);
}
void ConvexVertex(const acv_XY *polygon, const int L, const int p_step, std::vector<int> &ret_idxes, float convexT = 0, float mergeT = 0)
{
  // The polygon needs to have at least three points
  std::vector<int> &upperIdx = ret_idxes;
  upperIdx.resize(0);
  if (L < 3)
  {
    return;
  }

  upperIdx.push_back(0);
  upperIdx.push_back(1);
  /*
	We piecewise construct the convex hull and combine them at the end of the method. Note that this could be
	optimized by combing the while loops.
	*/
  for (size_t i = 2; i < L; i++)
  {

    while (upperIdx.size() >= 2)
    {

      acv_XY p1 = TYPE_JUMP(acv_XY, polygon, upperIdx[(upperIdx.size() - 2)] * p_step);
      acv_XY p2 = TYPE_JUMP(acv_XY, polygon, upperIdx[(upperIdx.size() - 1)] * p_step);
      acv_XY p3 = TYPE_JUMP(acv_XY, polygon, i * p_step);
      float crossP = CrossProduct_norm(p1, p2, p3);
      if (crossP >= -convexT)
      {
        // LOGI("pop: p1:%f %f  p2:%f %f  pc:%f %f      idx:%d",p1.x,p1.y,p2.x,p2.y,polygon[i].x,polygon[i].y,upperIdx[(upperIdx.size() - 1)]);
        upperIdx.pop_back();
      }
      else
      {
        break;
      }
    }
    upperIdx.push_back(i);
  }

  if (mergeT > 0.0001)
    while (1)
    {

      int maxCP = -99999;
      int maxCP_idx = -1;
      for (size_t i = 1; i < upperIdx.size() - 1; i++)
      {
        acv_XY p1 = TYPE_JUMP(acv_XY, polygon, upperIdx[i - 1] * p_step);
        acv_XY pM = TYPE_JUMP(acv_XY, polygon, upperIdx[i - 0] * p_step);
        acv_XY p2 = TYPE_JUMP(acv_XY, polygon, upperIdx[i + 1] * p_step);
        float crossP = CrossProduct_norm(p1, pM, p2);
        LOGI("i:[%d]  -mergeT:%f crossP:%f", i, -mergeT, crossP);
        if (-mergeT < crossP && maxCP < crossP)
        {
          maxCP = crossP;
          maxCP_idx = i;
        }
      }

      if (maxCP_idx != -1)
      {
        for (size_t i = maxCP_idx; i < upperIdx.size() - 1; i++)
        {
          upperIdx[i] = upperIdx[i + 1];
        }
        upperIdx.resize(upperIdx.size() - 1);
        //do vertex reduction
      }

      LOGI("upperIdx.size():%d", upperIdx.size());
      if (maxCP_idx == -1 || upperIdx.size() <= 2)
        break;
    }

  for (size_t i = 1; i < upperIdx.size() - 1; i++)
  {
    acv_XY p1 = TYPE_JUMP(acv_XY, polygon, upperIdx[i - 1] * p_step);
    acv_XY pM = TYPE_JUMP(acv_XY, polygon, upperIdx[i - 0] * p_step);
    acv_XY p2 = TYPE_JUMP(acv_XY, polygon, upperIdx[i + 1] * p_step);
    float crossP = CrossProduct_norm(p1, pM, p2);
    LOGI(">>i:[%d]  -mergeT:%f crossP:%f", i, -mergeT, crossP);
  }
  // upperIdx.insert(upperIdx.end(), lowerIdx.begin(), lowerIdx.end());
  return;
}
acv_XY Image_mm_Domain_TO_TemplateDomain(acv_XY im_mm_pt, float sin, float cosin, float flip_f, acv_XY objCenter_pix, float mmpp)
{ //  sp1...ret......sp2 <= 0.3333
  acv_XY pt = acvVecSub(im_mm_pt,acvVecMult( objCenter_pix, mmpp));


  pt = acvRotation(-sin, cosin, pt);
  if (flip_f < 0)
    pt.y = -pt.y;

  return pt;
}
acv_XY TemplateDomain_TO_PixDomain(acv_XY temp_pt, float sin, float cosin, float flip_f, acv_XY objCenter_pix, float mmpp)
{ //  sp1...ret......sp2 <= 0.3333

  acv_XY pt = acvRotation(sin, cosin, flip_f, temp_pt);

  return acvVecAdd(acvVecMult(pt, 1 / mmpp), objCenter_pix); //convert to pixel unit
}

// VISSELE_SBM_ROI_DUMP=<dir>: write the tiles the matcher will actually compare.
//
// Called from BOTH places that turn the def's object-mm ROI points into
// template pixels -- the fresh extraction and the cached load -- into separate
// subdirectories, because the two carry their crop geometry differently
// (originPx vs ccrop.tl()+corg) and "the generate button looked right" says
// nothing about what a LOADED def runs with. Comparing the two directories is
// the point.
//
// The question this answers cannot be answered from the numbers: object mm,
// full-image px and crop-relative px all look plausible when they are wrong,
// and a point that lands one arm over on a repeating part still produces a
// confident match at a pose that is 90 degrees out. The tile is the only
// artefact that shows WHICH piece of the part a point sits on.
//
// Off unless the variable is set -- (2*half+1)^2 per point per load.
static void dump_roi_tiles(const char *tag, const cv::Mat &templ_img,
                           const cv::Rect &crop, const acv_XY &originFull,
                           const std::vector<acv_XY> &pts_mm,
                           const std::vector<cv::Point2f> &opt_pts,
                           float rs, float rc, float rf, double mmpp)
{
  const char *dumpdir = getenv("VISSELE_SBM_ROI_DUMP");
  if (dumpdir == NULL || templ_img.empty()) return;
  const int h = sbm::kDefaultROIHalfPublic;
  std::string dir = std::string(dumpdir) + "/" + tag;
  cv::utils::fs::createDirectories(dir);   // both tags under one dump dir
  FILE *csv = fopen((dir + "/roi_points.csv").c_str(), "w");
  if (csv)
    fprintf(csv, "i,obj_mm_x,obj_mm_y,full_px_x,full_px_y,crop_px_x,crop_px_y,"
                 "centre_rel_x,centre_rel_y,in_bounds\n");
  cv::imwrite(dir + "/templ.png", templ_img);
  const float tcx = crop.width / 2.0f, tcy = crop.height / 2.0f;
  for (size_t i = 0; i < opt_pts.size() && i < pts_mm.size(); i++)
  {
    acv_XY full = TemplateDomain_TO_PixDomain(pts_mm[i], rs, rc, rf, originFull, (float)mmpp);
    const cv::Point2f &cp = opt_pts[i];
    int tx = (int)(cp.x + tcx + 0.5f), ty = (int)(cp.y + tcy + 0.5f);
    bool ok = (tx - h >= 0 && ty - h >= 0 && tx + h < templ_img.cols && ty + h < templ_img.rows);
    if (csv)
      fprintf(csv, "%d,%.5f,%.5f,%.2f,%.2f,%.2f,%.2f,%.2f,%.2f,%d\n",
              (int)i, pts_mm[i].x, pts_mm[i].y, full.x, full.y,
              full.x - crop.x, full.y - crop.y, cp.x, cp.y, ok ? 1 : 0);
    // Out of bounds is the interesting case, not a reason to stay quiet:
    // precomputeFeatureCaches simply `continue`s past such a point, so a def can
    // lose half its ROI points and still run and still look fine.
    if (!ok)
    {
      LOGW("[shape][roi-dump/%s] point %d at crop px (%d,%d) is outside the "
           "template %dx%d -- the matcher will SKIP it",
           tag, (int)i, tx, ty, templ_img.cols, templ_img.rows);
      continue;
    }
    cv::Mat tile = templ_img(cv::Rect(tx - h, ty - h, 2 * h + 1, 2 * h + 1)).clone();
    char nm[512];
    snprintf(nm, sizeof(nm), "%s/roi_%02d_tx%d_ty%d.png", dir.c_str(), (int)i, tx, ty);
    cv::imwrite(nm, tile);
  }
  if (csv) fclose(csv);
  LOGI("[shape][roi-dump/%s] wrote %d tiles + templ.png + roi_points.csv to %s",
       tag, (int)opt_pts.size(), dir.c_str());
}

// Inverse of TemplateDomain_TO_PixDomain: image-px → object-frame mm.
// Used to lift caliper-mode per-hit coordinates back into the def's own
// coordinate frame (centered around the object's nominal origin, no
// rotation), so consumers can compare them directly to def shape pt1/pt2.
acv_XY PixDomain_TO_TemplateDomain(acv_XY pix_pt, float sine, float cosine, float flip_f, acv_XY objCenter_pix, float mmpp)
{
  // 1) shift to object center, scale px → mm
  acv_XY pt = acvVecMult(acvVecSub(pix_pt, objCenter_pix), mmpp);
  // 2) inverse rotation: transpose of the forward rotation, then un-flip y.
  //    Forward (acvRotation): output = R(sine,cosine) · F(flip_f) · input
  //    Inverse:               input  = F(flip_f) · R^T · output
  acv_XY out;
  out.x =  pt.x * cosine + pt.y * sine;
  out.y = -pt.x * sine   + pt.y * cosine;
  out.y *= flip_f;
  return out;
}

acv_XY ConstrainMap::convert_polar(acv_XY from)
{
  // Local, distance-weighted SIMILARITY morph (Moving-Least-Squares form).
  //
  // LEGACY ASSUMPTION: locating anchors are CORNER points, so each anchor's
  // full 2D correspondence from_i -> to_i is trustworthy on BOTH axes (the
  // operator is told to constrain anchors to corners). We therefore fit, around
  // the query point and weighted by inverse distance, the local rotation+scale+
  // translation that best maps from_i -> to_i, and apply it to `from`.
  //
  // This keeps the local rotation/scale behaviour the old polar formulation was
  // reaching for, but in displacement space — without its coupling of the
  // correction to a point's absolute radius about the origin.
  //
  // Closed form (complex): subtract weighted centroids (handles translation),
  // then the similarity factor is  z = sum w (b * conj a) / sum w |a|^2  with
  // a_i = from_i - from_c, b_i = to_i - to_c, and  T(p) = to_c + z (x) (p-from_c).
  double wSum = 0;
  acv_XY fromC = {0, 0}, toC = {0, 0};
  bool doAdj = false;
  for (int i = 0; i < anchorPairs.size(); i++)
  {
    const anchorPair &pair = anchorPairs[i];
    if (pair.to.x != pair.to.x) // NAN
      continue;
    doAdj = true;
    float distance = acvDistance(from, pair.from);
    if (distance < 0.01)
      distance = 0.01;
    double w = (pair.weight > 0 ? pair.weight : 1.0) / distance;
    wSum  += w;
    fromC  = acvVecAdd(fromC, acvVecMult(pair.from, (float)w));
    toC    = acvVecAdd(toC,   acvVecMult(pair.to,   (float)w));
  }
  if (!doAdj || wSum <= 0)
    return from;
  fromC = acvVecMult(fromC, (float)(1.0 / wSum));
  toC   = acvVecMult(toC,   (float)(1.0 / wSum));

  // Weighted least-squares similarity factor z (complex scale*rotation).
  double numR = 0, numI = 0; // sum w * (b * conj(a))
  double den  = 0;           // sum w * |a|^2
  for (int i = 0; i < anchorPairs.size(); i++)
  {
    const anchorPair &pair = anchorPairs[i];
    if (pair.to.x != pair.to.x)
      continue;
    float distance = acvDistance(from, pair.from);
    if (distance < 0.01)
      distance = 0.01;
    double w = (pair.weight > 0 ? pair.weight : 1.0) / distance;
    double ax = pair.from.x - fromC.x, ay = pair.from.y - fromC.y;
    double bx = pair.to.x   - toC.x,   by = pair.to.y   - toC.y;
    numR += w * (bx * ax + by * ay); // Re(b * conj a)
    numI += w * (by * ax - bx * ay); // Im(b * conj a)
    den  += w * (ax * ax + ay * ay);
  }

  acv_XY p = acvVecSub(from, fromC);
  acv_XY mapped;
  if (den < 1e-12)
  {
    // Anchors (nearly) coincident -> rotation/scale under-determined; fall back
    // to a pure translation by the centroid offset (exact for a single anchor).
    mapped = p;
  }
  else
  {
    double zr = numR / den, zi = numI / den;
    mapped = acv_XY((float)(zr * p.x - zi * p.y),  // z (x) p  (complex multiply)
                    (float)(zi * p.x + zr * p.y));
  }
  return acvVecAdd(toC, mapped);
}

// Solve a small dense linear system M*x = b (n<=4) by Gauss elimination with
// partial pivoting. Returns false if M is singular. M is destroyed.
static bool solveDenseNxN(double M[4][4], double b[4], double x[4], int n)
{
  for (int col = 0; col < n; col++)
  {
    int piv = col;
    double best = fabs(M[col][col]);
    for (int r = col + 1; r < n; r++)
      if (fabs(M[r][col]) > best) { best = fabs(M[r][col]); piv = r; }
    if (best < 1e-18)
      return false;
    if (piv != col)
    {
      for (int c = 0; c < n; c++) { double t = M[col][c]; M[col][c] = M[piv][c]; M[piv][c] = t; }
      double t = b[col]; b[col] = b[piv]; b[piv] = t;
    }
    for (int r = col + 1; r < n; r++)
    {
      double f = M[r][col] / M[col][col];
      for (int c = col; c < n; c++) M[r][c] -= f * M[col][c];
      b[r] -= f * b[col];
    }
  }
  for (int r = n - 1; r >= 0; r--)
  {
    double s = b[r];
    for (int c = r + 1; c < n; c++) s -= M[r][c] * x[c];
    x[r] = s / M[r][r];
  }
  return true;
}

// Tangent precision of an edge anchor as a fraction of its normal precision.
// See solve_tps. Env MORPH_TANGENT_FLOOR overrides for experiments.
static double tps_tangent_floor()
{
  static double v = -1;
  if (v < 0) { const char *e = getenv("MORPH_TANGENT_FLOOR"); v = (e && atof(e) >= 0) ? atof(e) : 0.1; }
  return v;
}
#define TPS_TANGENT_FLOOR tps_tangent_floor()

// Directional weighted least-squares similarity fit (morph mode 1).
//
// Each valid anchor contributes ONE scalar constraint: the displacement of its
// template point, measured only ALONG its constrainVector (searchVec) — the
// perpendicular (bar-direction) component is unreliable and intentionally left
// unconstrained. We fit a single similarity T(p)=[sa -sb; sb sa]p + [stx;sty]
// minimizing  sum_i w_i ( cv_i . (T(from_i) - to_i) )^2  + ridge toward identity.
// The ridge keeps the 4x4 well-conditioned and degrades gracefully to identity
// when the anchors do not constrain a parameter (few/collinear/degenerate).
int ConstrainMap::solve()
{
  // Count valid anchors regardless of mode (used by callers as a quality signal).
  int valid = 0;
  for (size_t i = 0; i < anchorPairs.size(); i++)
    if (anchorPairs[i].to.x == anchorPairs[i].to.x) valid++; // not-NAN
  valid_count = valid;

  // Mode 0 computes its warp per-call in convert_polar; nothing to cache.
  if (mode == 0)
    return valid;
  // Mode 2: similarity-base RBF (handles mixed edge/corner anchors). Falls back to
  // the mode-1 WLS similarity when the RBF can't fit (too few anchors / singular)
  // so sparse-anchor defs keep the previous behaviour instead of collapsing to
  // identity. tps_valid stays false in that case -> convert() routes to WLS.
  if (mode == 2)
  {
    int n = solve_tps();
    if (tps_valid)
      return n;
    // fall through to the WLS solve below.
  }
  // Mode 1 (and mode-2 fallback): identity unless we have enough anchors to trust a fit.
  resetTransform();
  valid_count = valid;
  int need = min_anchors > 0 ? min_anchors : 2;
  if (valid < need)
  {
    // Falling back to identity means the constraint solve found nothing to
    // align to and the image is passed through unmorphed -- a measurement
    // quality event, not a status update. It sat at INFO and fired 82 times in
    // one bench run, invisible between thousands of per-frame camera lines.
    // Throttled because the interesting part is that it is happening at all,
    // and at what rate; one line per frame would just move the spam.
    if (valid < (int)anchorPairs.size())
      LOGW_EVERY_N(200, "locating degraded: only %d/%d valid anchors (need %d)"
                       " -> identity morph, object measured unaligned",
                   valid, (int)anchorPairs.size(), need);
    return valid;
  }

  // Active mask for optional MAD outlier rejection.
  std::vector<char> active(anchorPairs.size(), 1);
  int passes = (outlier_k > 0) ? 2 : 1;
  for (int pass = 0; pass < passes; pass++)
  {
    double M[4][4] = {{0}};
    double r[4] = {0};
    int used = 0;
    for (size_t i = 0; i < anchorPairs.size(); i++)
    {
      const anchorPair &p = anchorPairs[i];
      if (p.to.x != p.to.x) continue; // NAN
      if (!active[i]) continue;
      double cx = p.constrainVector.x, cy = p.constrainVector.y;
      double x = p.from.x, y = p.from.y;
      double u = p.to.x, v = p.to.y;
      double w = p.weight > 0 ? p.weight : 1.0;
      // A . theta = D, where theta = (sa, sb, stx, sty)
      double A[4] = { cx * x + cy * y, cy * x - cx * y, cx, cy };
      double D = cx * u + cy * v;
      for (int a = 0; a < 4; a++)
      {
        for (int b = 0; b < 4; b++) M[a][b] += w * A[a] * A[b];
        r[a] += w * A[a] * D;
      }
      // Same tangent prior as solve_tps, for the same reason: two anchors with
      // x-normals are two equations for four unknowns, and the ridge below
      // (1e-3 of the trace) let a rotation about a far-away point satisfy both
      // -- on frame 39_414 of 10221 that moved every other feature 1.2-1.8 mm
      // and produced 28 NAs where the un-morphed pose had 11. The tangent row
      // says the anchor did not move ALONG its edge, weakly, so the unobserved
      // directions resolve to "no deformation" instead of to whatever the
      // solver finds cheapest.
      {
        const double tx = -cy, ty = cx;                 // tangent
        const double wt = (p.w_minor > 0 ? p.w_minor : TPS_TANGENT_FLOOR) * w;
        const double At[4] = { tx * x + ty * y, ty * x - tx * y, tx, ty };
        const double Dt = (p.w_minor > 0) ? (tx * u + ty * v) : (tx * x + ty * y); // corner: data; edge: stay
        for (int a = 0; a < 4; a++)
        {
          for (int b = 0; b < 4; b++) M[a][b] += wt * At[a] * At[b];
          r[a] += wt * At[a] * Dt;
        }
      }
      used++;
    }
    if (used < need) { resetTransform(); valid_count = used; return used; }

    // Ridge toward identity target (sa,sb,stx,sty) = (1,0,0,0), scaled relative
    // to the data so it is negligible when the anchors fully constrain a param.
    double trace = M[0][0] + M[1][1] + M[2][2] + M[3][3];
    double lam = (double)reg * (trace / 4.0 + 1e-9);
    M[0][0] += lam; r[0] += lam * 1.0;
    M[1][1] += lam; /* target 0 */
    M[2][2] += lam; /* target 0 */
    M[3][3] += lam; /* target 0 */

    double theta[4];
    if (!solveDenseNxN(M, r, theta, 4))
    {
      resetTransform();
      valid_count = used;
      return used;
    }
    sa = theta[0]; sb = theta[1]; stx = theta[2]; sty = theta[3];

    if (outlier_k <= 0 || pass == passes - 1) break;

    // Residuals along each anchor's constrainVector, then MAD-gate.
    std::vector<double> res;
    std::vector<size_t> idx;
    for (size_t i = 0; i < anchorPairs.size(); i++)
    {
      const anchorPair &p = anchorPairs[i];
      if (p.to.x != p.to.x || !active[i]) continue;
      acv_XY t = convert(p.from); // uses cached sa,sb,stx,sty (mode 1)
      double e = p.constrainVector.x * (t.x - p.to.x) + p.constrainVector.y * (t.y - p.to.y);
      res.push_back(fabs(e));
      idx.push_back(i);
    }
    if (res.size() <= (size_t)need) break;
    std::vector<double> sorted = res;
    std::sort(sorted.begin(), sorted.end());
    double med = sorted[sorted.size() / 2];
    std::vector<double> dev(res.size());
    for (size_t i = 0; i < res.size(); i++) dev[i] = fabs(res[i] - med);
    std::sort(dev.begin(), dev.end());
    double mad = 1.4826 * dev[dev.size() / 2];
    if (mad < 1e-9) break; // residuals already tight
    int dropped = 0;
    for (size_t i = 0; i < res.size(); i++)
      if (res[i] > med + outlier_k * mad)
      {
        // Keep at least `need` anchors active.
        if ((int)idx.size() - dropped - 1 < need) break;
        active[idx[i]] = 0;
        dropped++;
      }
    if (dropped == 0) break; // converged, no need for second pass
  }
  return valid_count;
}

acv_XY ConstrainMap::convert(acv_XY from)
{
  if (mode == 0)
    return convert_polar(from);
  if (mode == 2 && tps_valid)
    return convert_tps(from);
  // Mode 1 (and mode-2 fallback when the RBF couldn't fit): cached similarity.
  acv_XY out;
  out.x = (float)(sa * from.x - sb * from.y + stx);
  out.y = (float)(sb * from.x + sa * from.y + sty);
  return out;
}

// Thin-plate-spline radial basis: phi(r) = r^2 * log(r^2),  phi(0)=0.
static double tps_phi_r2(double r2)
{
  if (r2 < 1e-12) return 0.0;
  return r2 * std::log(r2);
}

// ---- Morph effectiveness test hook (diagnostics only) --------------------
// Injects a known REGIONAL deformation field D(p) onto detected anchor targets
// so the morph "sees" a ground-truth deformation on an undeformed frame. The
// metric is whether cm.convert(q) tracks q + D(q) (i.e. the inspection window
// stays on the feature). Zero overhead unless MORPH_FIELD_AMP is set.
//   MORPH_FIELD_AMP  amplitude: mm (type=trans) or DEGREES (type=rot); 0=>disabled
//   MORPH_FIELD_TYPE "trans" (gaussian translation, default) | "rot" (local rotation)
//   MORPH_FIELD_C    "cx,cy"  bump/rotation centre in object-frame mm (default arc)
//   MORPH_FIELD_SIG  gaussian sigma in mm (default 1.6)
//   MORPH_FIELD_DIR  "dx,dy"  translation direction (type=trans only; default 1,0)
// type=rot models the photo's case: the region near C rotates (the rod tilts), so a
// good morph must reproduce the LOCAL ROTATION to keep the caliper window aligned.
// p is the template/object-frame anchor position (cm.anchorPairs[].from).
static bool synth_field_enabled()
{
  static bool init = false, on = false;
  if (!init) { init = true; const char *a = getenv("MORPH_FIELD_AMP"); on = (a && atof(a) != 0.0); }
  return on;
}
static acv_XY synth_morph_field(acv_XY p)
{
  static bool init = false, is_rot = false;
  static double amp = 0, cx = 1.55, cy = -0.30, sig = 1.6, dx = 1, dy = 0;
  if (!init)
  {
    init = true;
    const char *a = getenv("MORPH_FIELD_AMP"); if (a) amp = atof(a);
    const char *c = getenv("MORPH_FIELD_C");   if (c) sscanf(c, "%lf,%lf", &cx, &cy);
    const char *s = getenv("MORPH_FIELD_SIG");  if (s) sig = atof(s);
    const char *d = getenv("MORPH_FIELD_DIR");  if (d) { sscanf(d, "%lf,%lf", &dx, &dy);
      double n = sqrt(dx * dx + dy * dy); if (n > 0) { dx /= n; dy /= n; } }
    const char *t = getenv("MORPH_FIELD_TYPE"); if (t && strcmp(t, "rot") == 0) is_rot = true;
  }
  acv_XY r = acv_XY(0, 0);
  if (amp == 0) return r;
  double ex = p.x - cx, ey = p.y - cy;
  double g = exp(-(ex * ex + ey * ey) / (2.0 * sig * sig));
  if (is_rot)
  {
    // Gaussian-enveloped local rotation: near C rotate by amp degrees, ->0 far away.
    double th = amp * (3.14159265358979323846 / 180.0) * g;
    double ct = cos(th), st = sin(th);
    r.x = (float)(ct * ex - st * ey - ex);   // (R*e - e).x
    r.y = (float)(st * ex + ct * ey - ey);   // (R*e - e).y
  }
  else
  {
    r.x = (float)(amp * g * dx);
    r.y = (float)(amp * g * dy);
  }
  return r;
}

// Similarity-base RBF fit (mode 2). The global part is a 4-DOF SIMILARITY
// (rotation+scale+translation, shared between x and y) instead of a 6-DOF affine
// -- removing the shear / anisotropic-scale freedom that made the old affine-base
// TPS wobble under sparse rank-1 anchors. A TPS-kernel RBF residual captures the
// REGIONAL (non-affine) part a global similarity can't. Each anchor contributes a
// 2x2 precision W = w_major*n n^T + w_minor*t t^T (n = constrainVector, t = perp):
// edge anchors (w_minor=0) constrain only along their normal, corner anchors
// (w_minor~w_major) constrain 2D -- all blended in one coupled solve. Unknowns:
//   u = [cx(N) | cy(N) | a | b | tx | ty],
//   fx = a*x - b*y + tx + sum cx_j phi(|p-from_j|)
//   fy = b*x + a*y + ty + sum cy_j phi(|p-from_j|)
// The result is stored into ax/ay as (tx,a,-b)/(ty,b,a) so convert_tps is unchanged.
int ConstrainMap::solve_tps()
{
  tps_valid = false;
  std::vector<int> idx;
  for (size_t i = 0; i < anchorPairs.size(); i++)
    if (anchorPairs[i].to.x == anchorPairs[i].to.x) idx.push_back((int)i); // not NAN
  int N = (int)idx.size();
  valid_count = N;
  int need = min_anchors > 0 ? min_anchors : 3;
  if (N < need) return N; // caller falls back to identity (tps_valid stays false)

  std::vector<acv_XY> X(N);
  for (int a = 0; a < N; a++) X[a] = anchorPairs[idx[a]].from;
  std::vector<std::vector<double>> K(N, std::vector<double>(N, 0.0));
  for (int a = 0; a < N; a++)
    for (int b = 0; b < N; b++)
    {
      double dx = X[a].x - X[b].x, dy = X[a].y - X[b].y;
      K[a][b] = tps_phi_r2(dx * dx + dy * dy);
    }

  // u = [cx(N) | cy(N) | a | b | tx | ty]
  const int M = 2 * N + 4, OA = 2 * N, OB = 2 * N + 1, OTX = 2 * N + 2, OTY = 2 * N + 3;
  cv::Mat S   = cv::Mat::zeros(M, M, CV_64F);
  cv::Mat rhs = cv::Mat::zeros(M, 1, CV_64F);
  std::vector<double> mx(M), my(M);

  for (int a = 0; a < N; a++)
  {
    const anchorPair &p = anchorPairs[idx[a]];
    double nx = p.constrainVector.x, ny = p.constrainVector.y;
    double nrm = std::sqrt(nx * nx + ny * ny);
    if (nrm > 1e-9) { nx /= nrm; ny /= nrm; } else { nx = 1; ny = 0; }
    double wMaj = (p.weight  > 0) ? p.weight  : 1.0;  // precision along normal
    double wMin = (p.w_minor > 0) ? p.w_minor : 0.0;  // precision along tangent
    double ux = p.to.x, uy = p.to.y;
    // An edge anchor (w_minor == 0) says nothing about motion ALONG the edge:
    // its first-hit lands wherever the edge is, and the tangent offset between
    // `from` and `to` is where the operator clicked, not deformation. Left
    // unobserved, that direction is a null space of the 2N+4 unknowns, and the
    // 1e-6 ridge below did not hold it: on the recipe's own registration image
    // three anchors with x-normals and <0.09 mm of data moved the frame 0.3 mm
    // in y, and on a live frame 3.7 mm -- every caliper off the part.
    // So give the tangent a weak observation of ZERO motion: the target is the
    // normal-projected `to`, and the tangent precision is a fraction of the
    // normal's. Weak enough that a corner anchor or several consistent normals
    // still win; strong enough that "no data" means "no deformation".
    if (wMin <= 0.0)
    {
      const double dn = (p.to.x - p.from.x) * nx + (p.to.y - p.from.y) * ny;
      ux = p.from.x + nx * dn;
      uy = p.from.y + ny * dn;
      wMin = TPS_TANGENT_FLOOR * wMaj;
    }
    double w11 = wMaj * nx * nx + wMin * ny * ny;
    double w22 = wMaj * ny * ny + wMin * nx * nx;
    double w12 = (wMaj - wMin) * nx * ny;

    std::fill(mx.begin(), mx.end(), 0.0);
    std::fill(my.begin(), my.end(), 0.0);
    for (int j = 0; j < N; j++) { mx[j] = K[a][j]; my[N + j] = K[a][j]; }
    // similarity coupling: fx = a*x - b*y + tx ;  fy = a*y + b*x + ty
    mx[OA] = X[a].x; mx[OB] = -X[a].y; mx[OTX] = 1.0;
    my[OA] = X[a].y; my[OB] =  X[a].x; my[OTY] = 1.0;

    for (int r = 0; r < M; r++)
    {
      double mxr = mx[r], myr = my[r];
      if (mxr == 0.0 && myr == 0.0) continue;
      double *Srow = S.ptr<double>(r);
      for (int c = 0; c < M; c++)
        Srow[c] += w11 * mxr * mx[c] + w12 * (mxr * my[c] + myr * mx[c]) + w22 * myr * my[c];
      rhs.at<double>(r, 0) += w11 * mxr * ux + w12 * (mxr * uy + myr * ux) + w22 * myr * uy;
    }
  }

  // Bending energy lambda*(cx^T K cx + cy^T K cy): add lambda*K to the cx,cy blocks.
  // Penalises the RBF residual so the global similarity explains as much as it can
  // and the kernel only bends where a similarity genuinely cannot fit.
  double lam = (tps_lambda > 0) ? tps_lambda : 0.0;
  for (int a = 0; a < N; a++)
    for (int b = 0; b < N; b++)
    {
      S.at<double>(a,     b)     += lam * K[a][b];
      S.at<double>(N + a, N + b) += lam * K[a][b];
    }
  // Regularize the global similarity toward IDENTITY (a=1, b=0, tx=0, ty=0) and the
  // RBF coeffs toward 0. With rank-1 anchors the unobserved direction is a null space;
  // ridging to identity keeps that direction at "no deformation". CRITICAL: scale the
  // ridge to the similarity block's OWN data magnitude (its strongest diagonal), NOT
  // the global trace -- the bending block (lam*K) dominates the trace and would make
  // the ridge so strong it suppresses even a fully-observed translation. As a small
  // fraction of the strongest observed DOF, the ridge is negligible where a DOF is
  // observed (data wins -> full correction) yet still resolves the unobserved null
  // direction to identity.
  double sdmax = 0.0;
  for (int k : {OA, OB, OTX, OTY}) sdmax = std::max(sdmax, S.at<double>(k, k));
  double gamma = (double)((reg > 0 ? reg : 1e-3f)) * (sdmax + 1.0);
  S.at<double>(OA,  OA)  += gamma; rhs.at<double>(OA,  0) += gamma; // a  -> 1
  S.at<double>(OB,  OB)  += gamma;                                  // b  -> 0
  S.at<double>(OTX, OTX) += gamma;                                  // tx -> 0
  S.at<double>(OTY, OTY) += gamma;                                  // ty -> 0
  // The RBF coefficients ridge at the SAME strength as the similarity, not
  // 1e-6 of it: they are the part of the model with the most freedom and the
  // least data, and the previous value let them carry the whole null space.
  for (int j = 0; j < 2 * N; j++) S.at<double>(j, j) += gamma; // c -> 0

  cv::Mat theta;
  if (!cv::solve(S, rhs, theta, cv::DECOMP_SVD)) return N; // singular -> fall back

  double a = theta.at<double>(OA, 0), b = theta.at<double>(OB, 0);
  double tx = theta.at<double>(OTX, 0), ty = theta.at<double>(OTY, 0);
  tps_centers = X;
  tps_cx.assign(N, 0.0); tps_cy.assign(N, 0.0);
  for (int j = 0; j < N; j++) { tps_cx[j] = theta.at<double>(j, 0); tps_cy[j] = theta.at<double>(N + j, 0); }
  // Store the similarity as an affine row so convert_tps stays unchanged:
  //   fx = ax0 + ax1*x + ax2*y = tx + a*x + (-b)*y ;  fy = ty + b*x + a*y
  tps_ax[0] = tx; tps_ax[1] = a;  tps_ax[2] = -b;
  tps_ay[0] = ty; tps_ay[1] = b;  tps_ay[2] =  a;
  tps_valid = true;
  return N;
}

acv_XY ConstrainMap::convert_tps(acv_XY from)
{
  if (!tps_valid) return from;
  double fx = tps_ax[0] + tps_ax[1] * from.x + tps_ax[2] * from.y;
  double fy = tps_ay[0] + tps_ay[1] * from.x + tps_ay[2] * from.y;
  for (size_t j = 0; j < tps_centers.size(); j++)
  {
    double dx = from.x - tps_centers[j].x, dy = from.y - tps_centers[j].y;
    double ph = tps_phi_r2(dx * dx + dy * dy);
    fx += tps_cx[j] * ph;
    fy += tps_cy[j] * ph;
  }
  return acv_XY((float)fx, (float)fy);
}

inline int valueWarping(int v, int ringSize)
{
  v %= ringSize;
  return (v < 0) ? v + ringSize : v;
}
void matchingErrorLocalMin_Refine(vector<acv_XY> &sigMatchErr, vector<acv_XY> &minMatchErr)
{
  minMatchErr.resize(0);
  for (int i = 0; i < sigMatchErr.size(); i++)
  {
    acv_XY pre = sigMatchErr[valueWarping(i - 1, sigMatchErr.size())];

    acv_XY cur = sigMatchErr[i];

    acv_XY post = sigMatchErr[valueWarping(i + 1, sigMatchErr.size())];

    if (pre.y > cur.y && post.y > cur.y)
    {
      minMatchErr.push_back(sigMatchErr[i]);
    }
  }
}

void minSegRefine(ContourSignature &tar, ContourSignature &src, float ScanW, int ScanCount, vector<acv_XY> &minMatchErr, bool flip, int fineStride = 1)
{
  vector<acv_XY> sigMatchErr(tar.signature_data.size());
  for (int i = 0; i < minMatchErr.size(); i++)
  {
    acv_XY cAng = minMatchErr[i];

    tar.match_span(src, cAng.x - ScanW, cAng.x + ScanW, ScanCount, sigMatchErr, fineStride, flip);

    acv_XY minErr = sigMatchErr[0];
    for (int j = 1; j < sigMatchErr.size(); j++)
    {
      if (minErr.y > sigMatchErr[j].y)
      {
        minErr = sigMatchErr[j];
      }
    }
    minMatchErr[i] = minErr;
  }
}

// FFT-based circular normalized cross-correlation angle finder.
//
// Minimizing the brute-force SSD over rotation -- (1/N) sum_i (tmpl[off+i]-qry[i])^2
// -- is identical to MAXIMIZING the circular cross-correlation
//   c[k] = sum_i tmpl[i+k] * qry[i]
// (the sum-of-squares terms are shift-invariant). The DFT delivers c[] at ALL
// k at once in O(N log N): c = IDFT( DFT(tmpl) * conj(DFT(qry)) ), so there is
// no coarse stride that can step over the true peak. We mean-subtract first
// (normalized cross-correlation -> robust to overall part size / DC level),
// take the global peak, and parabola-interpolate for sub-bin precision.
//
//   tmpl, qry      : radius arrays length N. 'offset' convention matches
//                    SignatureMatchingError (tmpl[offset+i] vs qry[i]), so the
//                    returned degrees are directly comparable to minMatchErr.x.
//   flip           : back-facing -> mirror the query (qry[(N-i)%N]).
//   out_offset_deg : best offset in degrees (bin index, since N bins == 360 deg).
//   returns        : normalized correlation peak in [-1,1] (1 == identical shape).
static float matchAngleFFT(const std::vector<acv_XY> &tmpl,
                           const std::vector<acv_XY> &qry,
                           bool flip, float &out_offset_deg)
{
  int N = (int)tmpl.size();
  out_offset_deg = NAN;
  if (N < 4 || (int)qry.size() != N) return -1.0f;

  cv::Mat t(1, N, CV_32F), q(1, N, CV_32F);
  for (int i = 0; i < N; i++)
  {
    t.at<float>(i) = tmpl[i].x;
    int qi = flip ? ((N - i) % N) : i;
    q.at<float>(i) = qry[qi].x;
  }
  cv::Scalar mt = cv::mean(t), mq = cv::mean(q);
  t -= mt[0]; q -= mq[0];
  double nt = cv::norm(t), nq = cv::norm(q);
  if (nt < 1e-9 || nq < 1e-9) return -1.0f;

  cv::Mat Ft, Fq, X, c;
  cv::dft(t, Ft, cv::DFT_COMPLEX_OUTPUT);
  cv::dft(q, Fq, cv::DFT_COMPLEX_OUTPUT);
  cv::mulSpectrums(Ft, Fq, X, 0, /*conjB=*/true);            // Ft * conj(Fq)
  cv::dft(X, c, cv::DFT_INVERSE | cv::DFT_REAL_OUTPUT | cv::DFT_SCALE);
  // c[k] = sum_i tmpl[i+k]*qry[i]  -> k is the offset aligning tmpl onto qry.

  int kb = 0; float vb = c.at<float>(0);
  for (int k = 1; k < N; k++) { float v = c.at<float>(k); if (v > vb) { vb = v; kb = k; } }

  // Parabolic sub-bin interpolation around the (periodic) peak.
  float ym1 = c.at<float>((kb - 1 + N) % N), yp1 = c.at<float>((kb + 1) % N);
  float den = ym1 - 2.0f * vb + yp1;
  float d = (den != 0.0f) ? 0.5f * (ym1 - yp1) / den : 0.0f;
  if (d >  0.5f) d =  0.5f;
  if (d < -0.5f) d = -0.5f;

  out_offset_deg = (kb + d) * 360.0f / N;
  return (float)(vb / (nt * nq));   // normalized correlation peak
}

// Exact circular SSD curve at every integer offset, via one FFT correlation:
//   SSD[k] = (1/N)*( ||tar||^2 + ||src||^2 - 2*corr[k] ),  corr[k]=sum_i tar[i+k]*src[i]
// This is the SAME metric as SignatureMatchingError(stride=1), but evaluated at
// ALL N offsets at once in O(N log N) instead of a coarse sweep. `flip` mirrors
// tar (matching the reverse= path). Stores acv_XY(bin_index, ssd) so downstream
// code (which treats .x as a bin index == degrees for N=360) is unchanged.
static void fftSSDcurve(ContourSignature &tar, ContourSignature &src, bool flip,
                        std::vector<acv_XY> &ssd)
{
  int N = (int)tar.signature_data.size();
  ssd.resize(N);
  if (N < 4 || (int)src.signature_data.size() != N)
  {
    for (int k = 0; k < N; k++) ssd[k] = acv_XY((float)k, 0.f);
    return;
  }
  cv::Mat a(1, N, CV_32F), b(1, N, CV_32F);
  double aa = 0, bb = 0;
  for (int i = 0; i < N; i++)
  {
    float av = flip ? tar.signature_data[(N - i) % N].x : tar.signature_data[i].x;
    float bv = src.signature_data[i].x;
    a.at<float>(i) = av; b.at<float>(i) = bv;
    aa += (double)av * av; bb += (double)bv * bv;
  }
  cv::Mat Fa, Fb, X, corr;
  cv::dft(a, Fa, cv::DFT_COMPLEX_OUTPUT);
  cv::dft(b, Fb, cv::DFT_COMPLEX_OUTPUT);
  cv::mulSpectrums(Fa, Fb, X, 0, /*conjB=*/true);                 // Fa*conj(Fb)
  cv::dft(X, corr, cv::DFT_INVERSE | cv::DFT_REAL_OUTPUT | cv::DFT_SCALE);
  const float invN = 1.0f / N;
  for (int k = 0; k < N; k++)
    ssd[k] = acv_XY((float)k, (float)((aa + bb - 2.0 * (double)corr.at<float>(k)) * invN));
}

void xrefine(ContourSignature &tar, ContourSignature &src, float roughScanCount, vector<acv_XY> &minMatchErr, bool flip, int roughStride = 3, int fineStride = 1, float tarPrecision = 1)
{
  // FFT angle search (default): one full-resolution SSD curve, local minima as
  // candidates, parabolic sub-bin interpolation. Same metric as the brute-force
  // sweep but ~3-4x faster and it never steps over the true peak. The legacy
  // coarse sweep + minSegRefine is kept behind INSP_MATCH_BRUTEFORCE=1 for A/B
  // and rollback.
  if (!getenv("INSP_MATCH_BRUTEFORCE"))
  {
    // FFT finds the candidate angles at full resolution (no coarse stride can
    // step over the true peak); minSegRefine then does the sub-bin polish with
    // the EXACT interpolated metric -- identical to the brute-force refinement,
    // so .x/.y stay on the legacy scale (a parabola on the discrete SSD biased
    // the angle on near-degenerate self-matches).
    std::vector<acv_XY> ssd;
    fftSSDcurve(tar, src, flip, ssd);
    matchingErrorLocalMin_Refine(ssd, minMatchErr);          // local minima -> candidates
    float ScanW = 1.5f;                                       // candidates already at 1-deg res
    float ScanCount = 3;
    for (;;)
    {
      int doScanCount = ScanCount * 2;
      float prec = 2.0f * ScanW / doScanCount;
      minSegRefine(tar, src, ScanW, doScanCount, minMatchErr, flip, fineStride);
      if (prec < tarPrecision) break;
      ScanW /= ScanCount;
    }
    return;
  }

  // ---- legacy brute-force coarse sweep + local refine (INSP_MATCH_BRUTEFORCE=1) ----
  vector<acv_XY> sigMatchErr(360);
  tar.match_span(src, 0, 360, roughScanCount, sigMatchErr, roughStride, flip);
  matchingErrorLocalMin_Refine(sigMatchErr, minMatchErr);
  float ScanW = 1.5 * 360 / roughScanCount;
  float ScanCount = 3;
  for (int i = 0;; i++)
  {
    int doScanCount = ScanCount * 2;
    float prec = 2.0 * ScanW / doScanCount;
    minSegRefine(tar, src, ScanW, doScanCount, minMatchErr, flip, fineStride); //over scan
    if (prec < tarPrecision)
    {
      break;
    }
    ScanW /= ScanCount; //shrink the scan width-> improve precision
  }
}

// v2 centroid-iter wrapper around xrefine. After each xrefine call, picks the
// global-min angle, computes residual e(theta) = r_q - r_t(theta + best_angle),
// solves closed-form (dx, dy) = mean(e*cos), mean(e*sin) (scaled), updates the
// sample center, re-samples tmp_sig from the new center, repeats. Final
// minMatchErr is the result of the last xrefine call.
//   center_io   : initial centroid in (mm, ideal coord). Updated to final value.
//   max_iter    : centroid-iter passes (typical 3-4 enough).
//   tol_mm      : break when |(dx, dy)| < tol_mm.
//   ret_score   : (optional) FFT-correlation-style score of best match on final iter.
void xrefine_v2_centroidIter(ContourSignature &tar, ContourSignature &src,
                             float roughScanCount, vector<acv_XY> &minMatchErr,
                             bool flip, int roughStride, int fineStride, float tarPrecision,
                             acv_XY &center_io, int max_iter, float tol_mm,
                             float *ret_score)
{
  if (src.cartesian_ideal.empty())
  {
    // v2 requested but cartesian wasn't populated -- fall back to v1 behavior.
    xrefine(tar, src, roughScanCount, minMatchErr, flip, roughStride, fineStride, tarPrecision);
    if (ret_score) *ret_score = NAN;
    return;
  }

  // Experiment toggle: INSP_V2_NO_CENTROID=1 keeps the v2 morph-boundary dual-sig
  // signature but matches it with the plain fixed-center xrefine (no centroid
  // iteration) -- i.e. isolate "what does the v2 signature alone buy us?".
  if (getenv("INSP_V2_NO_CENTROID"))
  {
    xrefine(tar, src, roughScanCount, minMatchErr, flip, roughStride, fineStride, tarPrecision);
    if (ret_score) { float b = FLT_MAX; for (auto &mm : minMatchErr) if (mm.y < b) b = mm.y; *ret_score = b; }
    return;
  }

  const int N = (int)src.signature_data.size();
  const float dtheta = 2.0f * M_PI / N;
  acv_XY center = center_io;

  // Lobe lock: which rotational lobe (orientation) is decided ONCE by the first,
  // fixed-center xrefine -- byte-identical to v1, so robust to a part's near-
  // rotational symmetry. Centroid iteration then only REFINES within that lobe.
  // Without this, each iter's full 0..360 xrefine can re-select a symmetric lobe
  // and the LSQ centroid update reinforces it -> converges to a wrong-but-low-
  // residual orientation (e.g. golden self-match landing 86 deg off). The band
  // must be < half the smallest expected symmetry period; legitimate centroid
  // refinement moves the angle only a few degrees, so 20 deg is safe.
  bool  locked = false;
  float lockAngleDeg = 0.0f;
  const float lobeBandDeg = 20.0f;

  const acv_XY center0 = center_io;       // CCL centroid: the trusted anchor.
  std::vector<acv_XY> minMatchErr_iter0;  // v1-equivalent result -> guaranteed fallback.
  float prevStep = FLT_MAX;               // for divergence detection.
  float maxDrift = 0.0f;                   // centroid wander cap (set after iter 0).

  for (int it = 0; it < max_iter; it++)
  {
    // iter 0 reuses the signature already built by convertContourGrid2Signature
    // so the first xrefine is byte-identical to v1. Subsequent iters resample
    // from the LSQ-corrected center.
    if (it > 0)
    {
      src.resampleFromCenter(center);
      // Match the legacy pipeline: convertContourGrid2Signature -> *=mm conv
      // -> sign360_process (which applies SignatureSoften with the known
      // window^2 attenuation). The template (feature_signature) is already
      // softened once at load, so we must apply the same processing here for
      // the 1D correlation to be apples-to-apples.
      std::vector<acv_XY> _dummy_buf;
      sign360_process(src.signature_data, _dummy_buf);
      src.CalcInfo();
    }

    xrefine(tar, src, roughScanCount, minMatchErr, flip, roughStride, fineStride, tarPrecision);

    if (it == 0)
    {
      minMatchErr_iter0 = minMatchErr;        // == v1 result (fixed center): fallback.
      maxDrift = 0.2f * src.mean;             // cap centroid wander to ~1/5 mean radius.
      if (!(maxDrift > 0)) maxDrift = 1.0f;   // mm floor if mean is degenerate.
    }

    // Pick the best refinement among local minima. iter 0: global min (locks the
    // lobe, == v1). Later iters: best min that stays WITHIN the locked lobe band,
    // so the centroid update can't be computed against a jumped symmetric lobe.
    int best_idx = -1; float best_err = FLT_MAX;
    for (size_t i = 0; i < minMatchErr.size(); i++)
    {
      if (locked)
      {
        float dd = minMatchErr[i].x - lockAngleDeg;
        while (dd > 180) dd -= 360; while (dd < -180) dd += 360;
        if (fabsf(dd) > lobeBandDeg) continue;   // outside the locked lobe
      }
      if (minMatchErr[i].y < best_err) { best_err = minMatchErr[i].y; best_idx = (int)i; }
    }
    if (best_idx < 0) break;
    if (!locked) { lockAngleDeg = minMatchErr[best_idx].x; locked = true; }  // lock after iter 0
    float best_angle = minMatchErr[best_idx].x * (float)(M_PI / 180.0);

    // Closed-form (dx, dy): residual e(theta) at the matched angle, project
    // onto cos/sin. With uniform sampling the normal equations diagonalize.
    int kshift = (int)round(best_angle / dtheta);
    float sum_ec = 0, sum_es = 0;
    for (int i = 0; i < N; i++)
    {
      int j = (i + kshift) % N; if (j < 0) j += N;
      float r_q = src.signature_data[i].x;
      float r_t = flip
                  ? tar.signature_data[(N - j) % N].x
                  : tar.signature_data[j].x;
      float e = r_q - r_t;
      float th = (float)(2.0 * M_PI * i / N);
      sum_ec += e * cosf(th);
      sum_es += e * sinf(th);
    }
    // (dx, dy) = (2/N) * sum(e * cos), (2/N) * sum(e * sin)
    // Sign: model residual ~ -dx cos - dy sin so center update: c_new = c - (dx, dy).
    // But by derivation in lab notes: e ~ -Delta_x cos - Delta_y sin (linearized),
    // where Delta = (sample_center - true_center). LSQ recovers Delta. So:
    //   true_center = sample_center - Delta
    float Delta_x = -(2.0f / N) * sum_ec;
    float Delta_y = -(2.0f / N) * sum_es;
    acv_XY new_center;
    new_center.x = center.x - Delta_x;
    new_center.y = center.y - Delta_y;
    float step = hypotf(Delta_x, Delta_y);
    // Reject a runaway centroid: it must stay near the trusted CCL centroid and
    // the steps must shrink. Either guard tripping => the LSQ is diverging (the
    // resampled signature is being pulled toward a wrong-lobe fit); stop and keep
    // the last good center.
    float totalDrift = hypotf(new_center.x - center0.x, new_center.y - center0.y);
    if (totalDrift > maxDrift || step > prevStep * 1.5f) break;
    prevStep = step;
    center = new_center;
    if (step < tol_mm) break;
  }

  // Final pass with the converged center if we actually shifted it.
  if (hypotf(center.x - center_io.x, center.y - center_io.y) > 1e-7f)
  {
    src.resampleFromCenter(center);
    std::vector<acv_XY> _dummy_buf;
    sign360_process(src.signature_data, _dummy_buf);
    src.CalcInfo();
    xrefine(tar, src, roughScanCount, minMatchErr, flip, roughStride, fineStride, tarPrecision);
  }
  // Fence off out-of-lobe candidates so the caller's own global-min selection
  // can't jump to a symmetric lobe this iteration already rejected. The final
  // xrefine above ran a fresh 0..360 scan, so its minMatchErr may again contain
  // the competing lobes.
  bool haveValid = !locked;   // if never locked, all candidates are valid.
  if (locked)
  {
    for (acv_XY &mm : minMatchErr)
    {
      float dd = mm.x - lockAngleDeg;
      while (dd > 180) dd -= 360; while (dd < -180) dd += 360;
      if (fabsf(dd) > lobeBandDeg) mm.y = FLT_MAX;        // reject (never chosen as min)
      else if (mm.y < FLT_MAX)     haveValid = true;      // an in-lobe survivor
    }
  }

  // Never-worse-than-v1 guarantee: if centroid iteration diverged so that no
  // in-lobe candidate survived, fall back to the iter-0 (fixed-center == v1)
  // result and its center.
  if (!haveValid && !minMatchErr_iter0.empty())
  {
    minMatchErr = minMatchErr_iter0;
    center = center0;
  }
  center_io = center;

  if (ret_score)
  {
    float best_err = FLT_MAX;
    for (auto &mm : minMatchErr) if (mm.y < best_err) best_err = mm.y;
    *ret_score = best_err;
  }
}

inline float angle_0_to_2pi(float ang)
{
  float _ang = fmod(ang, 2 * M_PI);
  return (_ang < 0) ? _ang + 2 * M_PI : _ang;
}

bool isAngleInRegion(float angle, float from, float to)
{
  angle = angle_0_to_2pi(angle);
  from = angle_0_to_2pi(from);
  to = angle_0_to_2pi(to);

  // LOGI("a:%f f:%f t:%f", angle * 180 / M_PI, from * 180 / M_PI, to * 180 / M_PI);
  if (to < from)
    to += 2 * M_PI;
  if (angle < from)
    angle += 2 * M_PI;
  return (angle >= to);
}


float SigMatchErrorNormalize(float error,ContourSignature &sig)
{
  return (sqrt(error) / sig.mean);
  // if()
  // return (sqrt(error) / sig.sigma);
}

//normalized_thres default value is obtained threshold by test no absolute reason
// bool isErrPass(float error,ContourSignature &sig,float normalized_thres=0.1)
// {
//   float errThres2nd=(error / sig.mean);
  
//   LOGI("error:%f sig.mean:%f errThres2nd:%f",error,sig.mean,errThres2nd);
//   if ((errThres2nd > normalized_thres))
//   {
//     return false;
//   }

//   return true;

// }

FeatureReport_searchPointReport FeatureManager_sig360_circle_line::SPointMatching_ReportGen(
  featureDef_searchPoint *def,
  FeatureReport_sig360_circle_line_single &singleReport,
  edgeTracking &eT,
  acv_XY calibCen,float mmpp,float cached_cos,float cached_sin,float flip_f)

{
// thres, spoint

  featureDef_searchPoint spoint = *def;
  spoint.margin /= mmpp;
  spoint.width /= mmpp;
  // include_range/manual_offset stored in def-mm; convert to px so
  // searchPoint_process can use them directly.
  spoint.include_range /= mmpp;
  spoint.manual_offset /= mmpp;
  acv_XY pos_raw = spoint.data.anglefollow.position;
  {
    // Relaxation: place at lerp(raw, morphed, morph_place_alpha). alpha<1 (during the
    // re-location iteration) damps overshoot; the final measurement runs at alpha=1.
    acv_XY cv = cm.convert(pos_raw);
    float a = morph_place_alpha;
    spoint.data.anglefollow.position =
        acv_XY(pos_raw.x + a * (cv.x - pos_raw.x), pos_raw.y + a * (cv.y - pos_raw.y));
  }
  acv_XY pos_cm = spoint.data.anglefollow.position;

  if (spoint.subtype == featureDef_searchPoint::anglefollow)
  {

    spoint.data.anglefollow.position =
        TemplateDomain_TO_PixDomain(spoint.data.anglefollow.position,
                                    cached_sin, cached_cos, flip_f, calibCen, mmpp);
  }
  if (getenv("SP_PT_DUMP"))
    fprintf(stderr, "[SPPT] id=%d posRaw=(%.3f,%.3f) afterCM=(%.3f,%.3f) afterPose(px)=(%.2f,%.2f) calibCen=(%.1f,%.1f) sin=%.4f cos=%.4f flip=%.0f mmpp=%.6f\n",
            def->id, pos_raw.x, pos_raw.y, pos_cm.x, pos_cm.y,
            spoint.data.anglefollow.position.x, spoint.data.anglefollow.position.y,
            calibCen.x, calibCen.y, cached_sin, cached_cos, flip_f, mmpp);

  FeatureReport_searchPointReport report = searchPoint_process(singleReport, calibCen, cached_sin, cached_cos, flip_f, 0, spoint, eT);

  report.pt =
      acvVecMult(report.pt, mmpp);
  // Convert caliper-mode per-edge hits from image-px to OBJECT-FRAME mm so
  // the WebUI can overlay them at the def's own pt1 in editor mode (matches
  // line/arc convention; see CORE0_1_CAVEATS.md §H2 / §H4).
  for (auto &h : report.cal_hits) {
    h.pt = PixDomain_TO_TemplateDomain(h.pt, cached_sin, cached_cos, flip_f, calibCen, mmpp);
  }
  // The scan band travels with the hits, in the same OBJECT-FRAME mm.
  //
  // It was emitted in image px, which is the frame the clip COUNTS are about,
  // and that left the canvas to invert the pose itself to draw the rectangle.
  // The UI already carries one overlay that re-derives a transform instead of
  // reading the core's answer -- the aux point -- and it draws the cross in a
  // different place from the number it labels. One inverse transform, here.
  //
  // `bar` is a DIRECTION: transform two points and subtract, rather than
  // writing the rotation out a second time and getting the flip sign wrong.
  if (report.clip.width > 0) {
    const acv_XY o0 = PixDomain_TO_TemplateDomain(report.clip.pt, cached_sin, cached_cos, flip_f, calibCen, mmpp);
    const acv_XY o1 = PixDomain_TO_TemplateDomain(acvVecAdd(report.clip.pt, report.clip.bar),
                                                  cached_sin, cached_cos, flip_f, calibCen, mmpp);
    report.clip.pt  = o0;
    // Unit, not unit*mmpp. Transforming two points and subtracting carries the
    // px->mm scale with it, and a "direction" whose length is 0.009 is a
    // number waiting to be multiplied by something.
    report.clip.bar = acvVecNormalize(acvVecSub(o1, o0));
    report.clip.width *= mmpp;
    report.clip.depth *= mmpp;
    // samples_off/rows_off are counts and nearest_bad stays in px: it is the
    // number the na_reason sentence prints, and the two must not disagree.
  }
  report.def = def;
  return report;

}



FeatureReport_circleReport FeatureManager_sig360_circle_line::CircleMatching_ReportGen(
  featureDef_circle *plineDef,edgeTracking &eT,
  acv_XY calibCen,float mmpp,float cached_cos,float cached_sin,float flip_f)
{

  featureDef_circle &cdef = *plineDef;

  float ppmm=1/mmpp;
  acv_XY m_pt1 = cm.convert(cdef.pt1);
  acv_XY m_pt2 = cm.convert(cdef.pt2);
  acv_XY m_pt3 = cm.convert(cdef.pt3);
  // Morph effectiveness test: report how well the morphed caliper points track
  // the ground-truth deformed position q + D(q). off_morph = |predicted-true|,
  // off_nomorph = |D(q)|; if off > caliper margin the feature is out of scope.
  if (synth_field_enabled()) {
    acv_XY q[3]   = {cdef.pt1, cdef.pt2, cdef.pt3};
    acv_XY pr[3]  = {m_pt1, m_pt2, m_pt3};
    const char *nm[3] = {"pt1", "pt2", "pt3"};
    for (int t = 0; t < 3; t++) {
      acv_XY d = synth_morph_field(q[t]);
      float truex = q[t].x + d.x, truey = q[t].y + d.y;
      float offm = sqrtf((pr[t].x-truex)*(pr[t].x-truex)+(pr[t].y-truey)*(pr[t].y-truey));
      float offn = sqrtf(d.x*d.x + d.y*d.y);
      fprintf(stderr, "[MORPHTEST] arc id=%d %s raw=(%.3f,%.3f) field=(%.3f,%.3f) pred=(%.3f,%.3f) off_nomorph=%.4f off_morph=%.4f\n",
              cdef.id, nm[t], q[t].x, q[t].y, d.x, d.y, pr[t].x, pr[t].y, offn, offm);
    }
  }

  m_pt1 = acvRotation(cached_sin, cached_cos, flip_f, m_pt1);
  m_pt2 = acvRotation(cached_sin, cached_cos, flip_f, m_pt2);
  m_pt3 = acvRotation(cached_sin, cached_cos, flip_f, m_pt3);

  m_pt1 = acvVecMult(m_pt1, ppmm);
  m_pt2 = acvVecMult(m_pt2, ppmm);
  m_pt3 = acvVecMult(m_pt3, ppmm);

  m_pt1 = acvVecAdd(m_pt1, calibCen);
  m_pt2 = acvVecAdd(m_pt2, calibCen);
  m_pt3 = acvVecAdd(m_pt3, calibCen);

  arc_data arcD = convert3Pts2ArcData(m_pt1, m_pt2, m_pt3);

  float initMatchingMargin = cdef.initMatchingMargin * ppmm;

  int matching_tor = initMatchingMargin;

  //LOGV("flip_f:%f angle:%f sAngle:%f  eAngle:%f",flip_f,angle,cdef.sAngle,cdef.eAngle);

  acv_XY center = arcD.circleTar.circumcenter;
  float sAngle = arcD.sAngle, eAngle = arcD.eAngle;
  float radius = arcD.circleTar.radius;

  // acvDrawCrossX(originalImage,
  //               center.x, center.y,
  //               4, 255,255,255);
  //LOGV("X:%f Y:%f r(%f)*ppmm(%f)=r(%f)",center.x,center.y,cdef.circleTar.radius,ppmm,radius);
  // Caliper path skips the contour-grid pre-scan: caliper_locate_circle does
  // its own image-space radial sweep and never reads m_sections.  The
  // maxD/minD/roughness block below already produced NAN when m_sections was
  // empty, so the report contract is unchanged for caliper consumers.
  if (cdef.locating != 1)
  {
    edge_grid.getContourPointsWithInCircleContour(
        center.x,
        center.y,
        radius,
        sAngle, eAngle, cdef.outter_inner,
        matching_tor, m_sections);
  }
  else
  {
    m_sections.clear();
  }

  LOGV("edge_grid:%p flip_f:%f radius:%f sAngle:%f  eAngle:%f   XY:%f,%f ppmm:%f mmpp:%f ",&edge_grid, flip_f, radius, sAngle, eAngle,center.x,
  center.y,ppmm,mmpp);
  LOGV("matching_tor:%d initMatchingMargin:%f m_sections.size:%d",
  matching_tor,cdef.initMatchingMargin,m_sections.size());

  acv_CircleFit cf = {};
  FeatureReport_circleReport cr;

  cdef.tmp_pt.clear();
  cr.pt1 = cr.pt2 = cr.pt3 = acv_XY(NAN, NAN);


  if (m_sections.size() == 0 && cdef.locating != 1)
  {

    LOGE_EVERY_N(100, "Circle matching failed: resultR:%f defR:%f (1 line in 100)",
          cf.circle.radius, arcD.circleTar.radius);
    cr.def = plineDef;
    snprintf(cr.na_reason, sizeof(cr.na_reason),
             "no contour section for this arc (contour mode)");
    cr.status = FeatureReport_sig360_circle_line_single::STATUS_NA;
    return cr;
  }


  {
    float minFactor = 9999999;
    for (int tk = 0; tk < m_sections.size(); tk++)
    {
      float factor = m_sections[tk].dist;
      // if(flip_f<0)factor*=-1;
      // factor+=(m_sections[tk].sigma/100);

      LOGI("Sec[%d].dist:%f   f:%f",tk,m_sections[tk].dist,factor);

      if (minFactor > factor)
      {
        minFactor = factor;
      }
    }

    // LOGI("minFactor:%f",minFactor);
    for (int tk = 0; tk < m_sections.size(); tk++)
    {

      float factor = m_sections[tk].dist;
      // if(flip_f<0)factor*=-1;

      if (minFactor < factor) //only use the min one
      {
        m_sections[tk].section.clear();
      }
    }
  }






  // for (auto &secInfo : m_sections)
  // {

  //   eT.initTracking(secInfo,0);
  //   // eT.initTracking(secInfo,3);
  //   LOGI("secInfo.sigma:%f", secInfo.sigma);
  // }
  tmp_points.clear();
  for (int k = 0; k < m_sections.size(); k++)
  {

    eT.initTracking(m_sections[k], 0);
    vector<ContourFetch::ptInfo> &s_points = m_sections[k].section;
    // LOGI("secInfo[%d].sigma:%f size:%d",k, m_sections[k].sigma, m_sections[k].section.size());
    // for (int i = 0; i < s_points.size(); i++)
    // {
    //   acv_XY p = s_points[i].pt;
    //   bacpac->sampler->ideal2img(&p);
    //   int X = round(p.x);
    //   int Y = round(p.y);
    //   {
    //     originalImage->CVector[Y][X * 3] = i*(k+1)*10;
    //     originalImage->CVector[Y][X * 3 + 1] = 255;
    //     originalImage->CVector[Y][X * 3 + 2] = 255;
    //   }
    // }
    for (int i = 0; i < s_points.size(); i++)
    {
      tmp_points.push_back(s_points[i]);
    }
  }
  vector<ContourFetch::ptInfo> &s_points = tmp_points;

  // LOGI("NAN:  C=%d==",j);
  // for(int m=0;m<s_points.size();m++)
  // {
  //   LOGI("XY:%f %f  >> %f %f   edgeRsp:%f",s_points[m].sobel.x,s_points[m].sobel.y,s_points[m].pt.x,s_points[m].pt.y,s_points[m].edgeRsp);
  // }

  // Points that drove the fit, in image-px (same frame as cf.circle.circumcenter).
  // Populated by either branch below; used afterward for envelope fit modes.
  std::vector<acv_XY> envelope_pts;
  // HOW MANY CALIPERS FOUND AN EDGE, carried out of the caliper block.
  //
  // The failure path below cannot read `rr` -- it is scoped to that block --
  // and cf.matching_pts is only assigned when the fit SUCCEEDS, so on failure
  // it still holds the 0 that `acv_CircleFit cf = {}` put there. Reporting
  // that 0 as an edge count says "the calipers found nothing" when the truth
  // may be "they found 4 and 5 were required". -1 = the caliper path did not
  // run at all (contour mode).
  int cal_nValid = -1;
  if (cdef.locating == 1) // caliper/section circle fit (radial calipers)
  {
    CaliperParams cal;
    // Caliper sub-params come in as mm (def-file unit, matches the rest of
    // the schema) and are consumed here in px. initMatchingMargin above
    // already crossed that boundary via `* ppmm`; do the same for the
    // caliper params. Sentinels (cal_length=-1, cal_step=-1) pass through.
    cal.length = (cdef.cal_length > 0) ? (cdef.cal_length * ppmm) : initMatchingMargin; // px radial search half-length
    cal.width  = cdef.cal_width * ppmm;
    // The parse-time clamp is in def-mm and bounds nothing in px (CAVEATS §N: 64 mm
    // is 7,000 px here). A caliper wider or longer than the picture is a typo
    // (0.5 -> 500), and the cost it buys is minutes per frame with no error. Say so
    // and cap at the image edge, which is the most it could ever see anyway.
    {
      const cv::Mat &_img = eT.getImageCv();
      const float _lim = (float)std::max(_img.cols, _img.rows);
      if (_img.cols > 0 && (cal.width > _lim || cal.length > _lim))
      {
        LOGE_EVERY_N(50, "circle id=%d: caliper width %.0f px / length %.0f px exceeds the image "
                     "(%dx%d) -- def caliper.width/length are in mm (%.2f / %.2f); typo? capped to "
                     "the image edge (1 line in 50)", cdef.id, cal.width, cal.length, _img.cols,
                     _img.rows, cdef.cal_width, cdef.cal_length);
        if (cal.width  > _lim) cal.width  = _lim;
        if (cal.length > _lim) cal.length = _lim;
      }
    }
    cal.step   = (cdef.cal_step > 0) ? (cdef.cal_step * ppmm) : 1.0f;
    cal.min_inliers = cdef.cal_min_inliers;
    cal.max_error   = (cdef.cal_max_error > 0) ? (cdef.cal_max_error * ppmm) : 0;
    cal.soft_reject = cdef.cal_soft_reject;   // unitless
    cal.edge.method       = cdef.edge_method;
    cal.edge.polarity     = cdef.edge_polarity;
    cal.edge.nth          = cdef.edge_nth;
    cal.edge.min_strength = cdef.edge_min_strength;
    cal.edge.rel_strength = cdef.edge_rel_strength;
    cal.edge.sigma        = cdef.edge_sigma;
    cal.edge.span         = cdef.edge_span;
    cal.edge.centroid     = cdef.edge_centroid;
    acv_XY off = eT.getImgOffset();
    acv_XY cc = acvVecSub(center, off);
    CaliperCircleResult rr;
    if (getenv("INSP_CALIPER_PASSTHROUGH"))
    {
      int n = std::max(1, cdef.cal_count);
      rr.ok = true;
      rr.hits.reserve(n);
      for (int i = 0; i < n; i++) {
        float t = (n == 1) ? 0.5f : (float)i / (float)(n - 1);
        float a = sAngle + (eAngle - sAngle) * t;
        CaliperHit h{};
        h.pt = { cc.x + radius * std::cos(a), cc.y + radius * std::sin(a) };
        h.status = 2; h.strength = 0;
        rr.hits.push_back(h);
      }
      rr.center = cc; rr.radius = radius;
      rr.rms = 0; rr.nInlier = n; rr.confidence = 1.0f;
    }
    else
    {
      rr = caliper_locate_circle(eT.getImageCv(), cc, radius, sAngle, eAngle,
                                 cdef.cal_count, cal, eT.getBacpac(), cdef.name, off);
    }
    cal_nValid = rr.nValid;
    if (rr.ok) { cf.circle.circumcenter = acvVecAdd(rr.center, off); cf.circle.radius = rr.radius;
                 cf.s = rr.rms; cf.matching_pts = rr.nInlier; cf.confidence = rr.confidence; }
    else { cf.circle.radius = NAN; }
    // Per-caliper hits → cr.cal_hits directly in OBJECT-FRAME mm. Convert
    // here at push time (not in the later mm-conversion block) because the
    // function has early-return paths between here and that block (e.g. when
    // the fit produces a NaN radius) — those would leave cal_hits in raw
    // image-px and break the WebUI's object-frame overlay assumption.
    // All hits (including missed) carry valid coords — Caliper.cpp stashes
    // the caliper's nominal anchor on miss.
    cr.cal_hits.reserve(rr.hits.size());
    // Search geometry as run, object frame -- see cal_geom in FeatureReport.h.
    cr.cal_geom.c0 = PixDomain_TO_TemplateDomain(acvVecAdd(cc, off), cached_sin, cached_cos, flip_f, calibCen, mmpp);
    cr.cal_geom.r0 = radius * mmpp;
    cr.cal_geom.len = cal.length * mmpp;
    cr.cal_geom.width = cal.width * mmpp;
    cr.cal_geom.polarity = (int)cal.edge.polarity;
    std::vector<acv_XY> dbg_pix_hits;  // image-absolute px, for debug overlay
    std::vector<int>    dbg_pix_st;
    for (const auto &h : rr.hits) {
      CaliperHit ih = h;
      acv_XY pix_pt = acvVecAdd(h.pt, off);   // image-relative → image-absolute px
      ih.pt = PixDomain_TO_TemplateDomain(pix_pt, cached_sin, cached_cos, flip_f, calibCen, mmpp);
      cr.cal_hits.push_back(ih);
      if (h.status == 2) envelope_pts.push_back(pix_pt);
      dbg_pix_hits.push_back(pix_pt);
      dbg_pix_st.push_back(h.status);
    }
    cr.cal_prof = std::move(rr.prof);   // see LineMatching_caliper
    // Debug dump: cropped 4x view of the caliper search arc + hits + fitted
    // circle, identical pattern to LineMatching_caliper's overlay.
    if (getenv("INSP_DUMP_CALIPER_DEBUG"))
    {
      const cv::Mat &src = eT.getImageCv();
      if (!src.empty() && !dbg_pix_hits.empty()) {
        acv_XY ccPix = acvVecAdd(cc, off);
        double minX = ccPix.x - radius, maxX = ccPix.x + radius;
        double minY = ccPix.y - radius, maxY = ccPix.y + radius;
        for (const auto &p : dbg_pix_hits) {
          if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
          if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
        }
        const int margin = 30;
        int x0 = std::max(0, (int)std::floor(minX) - margin);
        int y0 = std::max(0, (int)std::floor(minY) - margin);
        int x1 = std::min(src.cols, (int)std::ceil(maxX) + margin);
        int y1 = std::min(src.rows, (int)std::ceil(maxY) + margin);
        if (x1 > x0 && y1 > y0) {
          cv::Mat roi = src(cv::Rect(x0, y0, x1 - x0, y1 - y0)).clone();
          cv::Mat dbg;
          if (roi.channels() == 1) cv::cvtColor(roi, dbg, cv::COLOR_GRAY2BGR);
          else                     dbg = roi;
          const int scale = 4;
          cv::Mat up;
          cv::resize(dbg, up, cv::Size(dbg.cols * scale, dbg.rows * scale), 0, 0, cv::INTER_NEAREST);
          auto mapPt = [&](const acv_XY &p) {
            return cv::Point2f((float)((p.x - x0) * scale), (float)((p.y - y0) * scale));
          };
          auto drawCross = [&](cv::Point2f c, cv::Scalar col) {
            cv::line(up, cv::Point(c.x - 10, c.y), cv::Point(c.x + 10, c.y), col, 2, cv::LINE_AA);
            cv::line(up, cv::Point(c.x, c.y - 10), cv::Point(c.x, c.y + 10), col, 2, cv::LINE_AA);
          };
          // Red nominal search arc (from sAngle to eAngle at given radius around ccPix).
          int N = 64;
          for (int i = 0; i < N; i++) {
            float a0 = sAngle + (eAngle - sAngle) * i / N;
            float a1 = sAngle + (eAngle - sAngle) * (i + 1) / N;
            acv_XY p0 = { ccPix.x + radius * std::cos(a0), ccPix.y + radius * std::sin(a0) };
            acv_XY p1 = { ccPix.x + radius * std::cos(a1), ccPix.y + radius * std::sin(a1) };
            cv::line(up, mapPt(p0), mapPt(p1), cv::Scalar(0,0,255), 1, cv::LINE_AA);
          }
          // Hit crosses.
          for (size_t i = 0; i < dbg_pix_hits.size(); i++) {
            cv::Scalar col = (dbg_pix_st[i] == 2) ? cv::Scalar(0,255,0) : cv::Scalar(140,140,140);
            drawCross(mapPt(dbg_pix_hits[i]), col);
          }
          // Cyan fitted circle.
          if (rr.ok && cf.circle.radius == cf.circle.radius) {
            for (int i = 0; i < 128; i++) {
              float a0 = (float)(2*M_PI * i / 128);
              float a1 = (float)(2*M_PI * (i + 1) / 128);
              acv_XY p0 = { cf.circle.circumcenter.x + cf.circle.radius * std::cos(a0),
                            cf.circle.circumcenter.y + cf.circle.radius * std::sin(a0) };
              acv_XY p1 = { cf.circle.circumcenter.x + cf.circle.radius * std::cos(a1),
                            cf.circle.circumcenter.y + cf.circle.radius * std::sin(a1) };
              cv::line(up, mapPt(p0), mapPt(p1), cv::Scalar(255,200,0), 1, cv::LINE_AA);
            }
          }
          char path[256];
          snprintf(path, sizeof(path), "/tmp/caliper_dbg_circle_%s.png",
                   (cdef.name[0] == '\0') ? "unnamed" : cdef.name);
          for (char *p = path + strlen("/tmp/caliper_dbg_circle_"); *p; p++)
            if (*p == '/' || *p == ' ') *p = '_';
          try { cv::imwrite(path, up); LOGI("caliper dbg dumped: %s (crop %dx%d ->4x)",
                                            path, x1 - x0, y1 - y0); }
          catch (const cv::Exception &ex) { LOGE("caliper dbg imwrite: %s", ex.what()); }
        }
      }
    }
  }
  else {
    circleRefine(s_points, s_points.size(), &cf);
    envelope_pts.reserve(s_points.size());
    for (const auto &p : s_points) envelope_pts.push_back(p.pt);
  }

  float minTor = matching_tor / 2;
  if (minTor < 1)
    minTor = 1;

  // Envelope fit (LS-center variant): keep cf.circle.circumcenter from the
  // LS fit, replace cf.circle.radius with max (outer) or min (inner) of
  // |center - pt| over the points that drove the fit. Same in both caliper
  // and contour modes; `envelope_pts` carries them in image-px.
  // No-op when fit_mode == 0, no points, or LS produced NaN.
  if (cdef.fit_mode != 0 && cf.circle.radius == cf.circle.radius && !envelope_pts.empty()) {
    const acv_XY cc = cf.circle.circumcenter;
    float rExt = (cdef.fit_mode == 2) ? FLT_MAX : 0.f;
    for (const auto &p : envelope_pts) {
      float dx = p.x - cc.x, dy = p.y - cc.y;
      float d  = sqrtf(dx*dx + dy*dy);
      if (cdef.fit_mode == 1) { if (d > rExt) rExt = d; }   // outer = max
      else                    { if (d < rExt) rExt = d; }   // inner = min
    }
    cf.circle.radius = rExt;
  }

  // LOGI("s_points.size():%d  r:%f", s_points.size(),cf.circle.radius);
  cr.circle = cf;
  cr.def = &cdef;

  // LOGI("C=%d===R:%f,pt:%f,%f , tarR:%f",
  //      j, cf.circle.radius,cf.circle.circumcenter.x ,cf.circle.circumcenter.y,radius);

  if (cf.circle.radius != cf.circle.radius) //check NaN
  {
    cr.def = plineDef;
    // LOGI("Circle search failed: resultR:%f defR:%f",
    //      cf.circle.radius, cdef.circleTar.radius);
    // Which of the two it is matters to whoever reads the record: too few
    // points to fit at all, or enough points that would not resolve to a
    // circle. Both used to arrive as a bare NA.
    // SAY HOW MANY CALIPERS WERE PLACED, not just how many found an edge.
    //
    // caliper_locate_circle sizes its hit list to cal_count
    // (`r.hits.assign(count, ...)`), so a def with no cal_count places ZERO
    // calipers, finds zero edges and fails with nValid < 3 -- which arrives
    // looking exactly like "the calipers all missed the wire". Those are
    // completely different problems (a recipe that was never given a count vs
    // an edge the scan could not see) and the record could not tell them
    // apart. cal_count is printed first for that reason.
    if (cdef.locating == 1)
      snprintf(cr.na_reason, sizeof(cr.na_reason),
               "circle fit failed: %d calipers placed, %d found an edge, %d needed",
               cdef.cal_count, cal_nValid,
               cdef.cal_min_inliers > 0 ? cdef.cal_min_inliers : 3);
    else
      snprintf(cr.na_reason, sizeof(cr.na_reason),
               "circle fit failed: contour mode, no circle through the sections");
    cr.status = FeatureReport_sig360_circle_line_single::STATUS_NA;
    return cr;
  }

  // if (drawDBG_IMG)
  // {

  //   acvDrawCrossX(originalImage,
  //                 center.x, center.y,
  //                 3, 3);

  //   acvDrawCrossX(originalImage,
  //                 cf.circle.circumcenter.x, cf.circle.circumcenter.y,
  //                 5, 3);

  //   acvDrawCircle(originalImage,
  //                 cf.circle.circumcenter.x, cf.circle.circumcenter.y,
  //                 cf.circle.radius,
  //                 20, 255, 0, 0);
  // }

  if (1)
  { //find the max & min  dist
    acv_XY center = cf.circle.circumcenter;
    const int angleRes = 360;
    float RArray[angleRes] = {-1};

    for (int k = 0; k < angleRes; k++)
    {
      RArray[k] = -1;
    }
    for (auto _pt : s_points)
    {
      // LOGI("pt:%0.2f,%0.2f,center:%0.2f,%0.2f",_pt.x,_pt.y,center.x,center.y);
      acv_XY pt = acvVecSub(_pt.pt, center);
      float theta_deg = atan2(pt.y, pt.x) * 180 / M_PI;
      if (theta_deg < 0)
      {
        theta_deg += 360;
      }
      // A NaN theta_deg (pt == center exactly) makes the (int) conversion UB
      // and then indexes a stack array with whatever came out. Clamp both
      // ends; the old code only handled the top.
      int thdegInt = (int)(theta_deg * angleRes / 360);
      if (!(thdegInt >= 0 && thdegInt < angleRes))
      {
        if (thdegInt >= angleRes) thdegInt -= angleRes;
        if (!(thdegInt >= 0 && thdegInt < angleRes)) continue; // NaN or still wild
      }

      float mag = hypot(pt.y, pt.x);
      if (RArray[thdegInt] < mag)
      {
        RArray[thdegInt] = mag;
      }
    }

    const float angleStep = 2 * M_PI / angleRes;
    const int angleSweepHS = 2; //-2 -1 0 1 2
    // float cosTable[angleSweepHS+1];
    // for(int k=0;k<=angleSweepHS;k++)
    // {
    //   cosTable[k]=cos(M_PI-k*angleStep);
    // }

    float maxDArray[angleRes / 2] = {-1};
    float minDArray[angleRes / 2] = {-1};
    float maxD = -1;
    float minD = __FLT_MAX__;

    //c^2=a^2+b^2-2ab cos(theda)
    for (int k = 0; k < angleRes / 2; k++)
    {
      float a = RArray[k];
      if (a < 0)
        continue;
      float maxC = -1;
      float minC = __FLT_MAX__;
      float _b = RArray[k + angleRes / 2];
      for (int m = -angleSweepHS; m <= angleSweepHS; m++)
      {
        int absm = m;
        if (absm < 0)
          absm = -absm;
        int idx2 = k + angleRes / 2 + m;
        if (idx2 >= angleRes)
          idx2 -= angleRes;
        float b = RArray[idx2];
        if (b < 0)
          continue;
        // float c = sqrt(a*a+b*b+2*a*b*cosTable[absm]);
        float c = a + b;

        // LOGI("a:%f,b:%f,c:%f",a,b,c);
        if (maxC < c)
          maxC = c;
        if (minC > c)
          minC = c;
      }
      // LOGI("maxC[%d]:%f  a:%f,b:%f",k,maxC,a,_b);
      if (maxC != -1)
      {
        maxDArray[k] = maxC;
        if (maxD < maxC)
          maxD = maxC;
        if (minD > maxC)
          minD = maxC;
      }
      if (minC != -1)
      {
        minDArray[k] = minC;
      }
    }

    cr.maxD = (maxD == -1) ? NAN : maxD;
    cr.minD = (minD == __FLT_MAX__) ? NAN : minD;
    LOGV("C===maxD:%f minD:%f", cr.maxD, cr.minD);

    for (auto pt : s_points)
    {
      cdef.tmp_pt.push_back(pt);
    }
    float rMIN, rMAX, rRMSE;
    roughness(cdef.tmp_pt, 5, &rMIN, &rMAX, &rRMSE);
    cr.roughness_MIN = rMIN;
    cr.roughness_MAX = rMAX;
    cr.roughness_RMSE = rRMSE;
    LOGV("C===R:%f,pt:%f,%f , tarR:%f, rMIN:%f ,rMAX:%f ,rRMSE:%f",
          cf.circle.radius, cf.circle.circumcenter.x, cf.circle.circumcenter.y, radius, rMIN, rMAX, rRMSE);
  }

  cr.pt1 = acvClosestPointOnCircle(m_pt1, cf.circle);
  cr.pt2 = acvClosestPointOnCircle(m_pt2, cf.circle);
  cr.pt3 = acvClosestPointOnCircle(m_pt3, cf.circle);

  if (cf.circle.radius < radius - initMatchingMargin ||
      cf.circle.radius > radius + initMatchingMargin)
  {
    cr.status = FeatureReport_sig360_circle_line_single::STATUS_FAILURE;
  }
  else
  {
    cr.status = FeatureReport_sig360_circle_line_single::STATUS_SUCCESS;
  }
  cr.def = plineDef;


  {
    
    cr.circle.s *= mmpp;
    cr.circle.circle.circumcenter =
        acvVecMult(cr.circle.circle.circumcenter, mmpp);
    cr.circle.circle.radius *= mmpp;
    cr.maxD *= mmpp;
    cr.minD *= mmpp;

    cr.roughness_MAX *= mmpp;
    cr.roughness_MIN *= mmpp;
    cr.roughness_RMSE *= mmpp;
    cr.pt1 = acvVecMult(cr.pt1, mmpp);
    cr.pt2 = acvVecMult(cr.pt2, mmpp);
    cr.pt3 = acvVecMult(cr.pt3, mmpp);
    // (cal_hits already in OBJECT-FRAME mm — converted at push-time above.)
  }




  return cr;
}

// Caliper/section line locating (docs/caliper_primitive_locating_design.md).
// lineDef.p0/p1 are in image px; initMatchingMargin already in px. Returns a
// px-unit report (caller converts to mm), matching the contour path's contract.
static FeatureReport_lineReport LineMatching_caliper(featureDef_line &lineDef, edgeTracking &eT, float flip_f)
{
  // Value-init (was memset — now UB because FeatureReport_lineReport carries
  // a std::vector<CaliperHit> cal_hits member).
  FeatureReport_lineReport Report = {};
  Report.status = FeatureReport_sig360_circle_line_single::STATUS_NA;

  // Flipped object: the def's p0->p1 ordering puts perp = rot90(p1-p0) on the
  // wrong side of the line in image space, breaking polarity (gradient sign)
  // and FIRST/LAST (scan order). Reversing p0/p1 reverses perp and the scan
  // range together, restoring both. The output report's line_vec and
  // end_pt1/end_pt2 are flipped back at the bottom so callers always see the
  // original p0->p1 convention.
  acv_XY p0_orig = lineDef.p0, p1_orig = lineDef.p1;
  if (flip_f < 0) std::swap(lineDef.p0, lineDef.p1);

  CaliperParams cal;
  cal.length = (lineDef.cal_length > 0) ? lineDef.cal_length : lineDef.initMatchingMargin; // px search half-length across edge
  cal.width  = lineDef.cal_width;
  cal.step   = (lineDef.cal_step > 0) ? lineDef.cal_step : 1.0f;
  cal.min_inliers = lineDef.cal_min_inliers;
  cal.max_error   = lineDef.cal_max_error;  // already mm→px via LineMatching_ReportGen
  cal.soft_reject = lineDef.cal_soft_reject;  // unitless, no conversion
  cal.edge.method       = lineDef.edge_method;
  cal.edge.polarity     = lineDef.edge_polarity;
  cal.edge.nth          = lineDef.edge_nth;
  cal.edge.min_strength = lineDef.edge_min_strength;
  cal.edge.rel_strength = lineDef.edge_rel_strength;
  cal.edge.sigma        = lineDef.edge_sigma;
  cal.edge.span         = lineDef.edge_span;
  cal.edge.centroid     = lineDef.edge_centroid;

  acv_XY off = eT.getImgOffset();
  acv_XY p0 = acvVecSub(lineDef.p0, off);
  acv_XY p1 = acvVecSub(lineDef.p1, off);
  CaliperLineResult r;
  if (getenv("INSP_CALIPER_PASSTHROUGH"))
  {
    // Debug bypass: don't run edge search; emit the nominal caliper centers
    // (evenly along p0→p1) as the hits. Useful for visualising "where the
    // caliper boxes sit" vs the actual edge, isolated from any matching
    // strength / polarity behaviour.
    int n = std::max(1, lineDef.cal_count);
    r.ok = true;
    r.hits.reserve(n);
    for (int i = 0; i < n; i++) {
      float t = (n == 1) ? 0.5f : (float)i / (float)(n - 1);
      CaliperHit h{};
      h.pt = { p0.x + (p1.x - p0.x) * t, p0.y + (p1.y - p0.y) * t };
      h.status = 2;
      h.strength = 0;
      r.hits.push_back(h);
    }
    // Synthesize a fit along p0->p1 so the downstream report doesn't NaN out.
    r.anchor = { (p0.x + p1.x) * 0.5f, (p0.y + p1.y) * 0.5f };
    acv_XY d = { p1.x - p0.x, p1.y - p0.y };
    float L = std::sqrt(d.x*d.x + d.y*d.y);
    r.dir = (L > 0) ? acv_XY{ d.x / L, d.y / L } : acv_XY{ 1.f, 0.f };
    r.rms = 0;
    r.nInlier = n;
    r.confidence = 1.0f;
  }
  else
  {
    r = caliper_locate_line(eT.getImageCv(), p0, p1, lineDef.cal_count, cal, eT.getBacpac(), lineDef.name, off);
  }
  if (r.ok)
  {
    // Orient the fitted direction to the def's p0->p1 convention (the TLS fit's
    // sign is arbitrary). Without this the line vector can come out flipped vs the
    // legacy/contour path, which flips dependent search points' search angle and
    // shifts their measures. Mirrors SingleMatching_line's target_vec dot-flip.
    acv_XY tdir = acvVecSub(lineDef.p1, lineDef.p0);
    if (r.dir.x * tdir.x + r.dir.y * tdir.y < 0) { r.dir.x = -r.dir.x; r.dir.y = -r.dir.y; }

    // Envelope offset. The direction above is the least-squares one and stays
    // that way; this only slides the line along its own normal until it rests
    // on the extreme INLIER -- outliers are already rejected, and letting one
    // define the envelope is how a speck of dirt becomes the measurement.
    //
    // Applied after the p0->p1 orientation on purpose: the normal, and so which
    // side "front" means, follows the direction the def drew, not the sign the
    // TLS solver happened to return.
    if (lineDef.fit_mode != 0 && r.nInlier > 0)
    {
      const acv_XY n = { -r.dir.y, r.dir.x };
      bool any = false; float ext = 0;
      for (const auto &h : r.hits)
      {
        if (h.status != 2) continue;          // inliers only
        const float d = (h.pt.x - r.anchor.x) * n.x + (h.pt.y - r.anchor.y) * n.y;
        if (!any) { ext = d; any = true; }
        else if (lineDef.fit_mode == 1) { if (d < ext) ext = d; }   // front = min
        else                            { if (d > ext) ext = d; }   // back  = max
      }
      if (any) r.anchor = acvVecAdd(r.anchor, acvVecMult(n, ext));
    }

    acv_XY anchor = acvVecAdd(r.anchor, off); // back to image coords
    Report.line.line.line_anchor = anchor;
    Report.line.line.line_vec = r.dir;
    Report.line.s = r.rms;
    Report.line.matching_pts = r.nInlier;
    Report.line.confidence = r.confidence;
    float t0 = (lineDef.p0.x-anchor.x)*r.dir.x + (lineDef.p0.y-anchor.y)*r.dir.y;
    float t1 = (lineDef.p1.x-anchor.x)*r.dir.x + (lineDef.p1.y-anchor.y)*r.dir.y;
    Report.line.end_pt1 = acv_XY(anchor.x + t0*r.dir.x, anchor.y + t0*r.dir.y);
    Report.line.end_pt2 = acv_XY(anchor.x + t1*r.dir.x, anchor.y + t1*r.dir.y);
    // Report.status follows r.ok which is gated by the configurable
    // cal.min_inliers (default 2). Previously hardcoded `>= 5` which made
    // even a perfectly-fittable 3- or 4-inlier line fail unnecessarily.
    if (r.ok) Report.status = FeatureReport_sig360_circle_line_single::STATUS_SUCCESS;
  }
  else
  {
    // The numbers that separate the causes: nothing found = the window, the
    // polarity or the floor; found but few kept = the hits do not lie on one
    // line within max_error. Same shape as the circle's.
    snprintf(Report.na_reason, sizeof(Report.na_reason),
             "line fit failed: %d calipers placed, %d found an edge, %d kept, %d needed",
             lineDef.cal_count, r.nValid, r.nInlier,
             lineDef.cal_min_inliers > 0 ? lineDef.cal_min_inliers : CALIPER_MIN_COUNT_LINE);
  }
  // Per-caliper hits → Report.cal_hits (rebased to image coords). All hits
  // are copied (including missed ones, which carry the caliper's nominal
  // anchor in pt — Caliper.cpp stashes it so the WebUI can show where
  // each miss happened).
  Report.cal_hits.reserve(r.hits.size());
  for (const auto &h : r.hits) {
    CaliperHit ih = h;
    ih.pt = acvVecAdd(h.pt, off);
    Report.cal_hits.push_back(ih);
  }
  // Empty unless DEBUG_EMIT edge_profile is on. Not rebased: the profile is an
  // across-edge series, its index already carries its own geometry (-L + i*step
  // px along the search direction), and it has no position in the image to
  // correct.
  Report.cal_prof = std::move(r.prof);
  // Debug: dump the caliper input image with the search line + hit dots
  // overlaid so the user can eyeball whether the green Xs they see in the
  // WebUI match what the caliper actually returned in image-pixel space.
  // Triggered only when env var INSP_DUMP_CALIPER_DEBUG is set (any value).
  if (getenv("INSP_DUMP_CALIPER_DEBUG"))
  {
    const cv::Mat &src = eT.getImageCv();
    if (!src.empty()) {
      // Bbox over search line + hits + fitted endpoints, then 20px margin.
      double minX = std::min(lineDef.p0.x, lineDef.p1.x);
      double maxX = std::max(lineDef.p0.x, lineDef.p1.x);
      double minY = std::min(lineDef.p0.y, lineDef.p1.y);
      double maxY = std::max(lineDef.p0.y, lineDef.p1.y);
      for (const auto &h : Report.cal_hits) {
        if (h.pt.x < minX) minX = h.pt.x; if (h.pt.x > maxX) maxX = h.pt.x;
        if (h.pt.y < minY) minY = h.pt.y; if (h.pt.y > maxY) maxY = h.pt.y;
      }
      const int margin = 30;
      int x0 = std::max(0, (int)std::floor(minX) - margin);
      int y0 = std::max(0, (int)std::floor(minY) - margin);
      int x1 = std::min(src.cols, (int)std::ceil(maxX) + margin);
      int y1 = std::min(src.rows, (int)std::ceil(maxY) + margin);
      if (x1 <= x0 || y1 <= y0) goto dbg_skip;
      cv::Mat roi = src(cv::Rect(x0, y0, x1 - x0, y1 - y0)).clone();
      cv::Mat dbg;
      if (roi.channels() == 1) cv::cvtColor(roi, dbg, cv::COLOR_GRAY2BGR);
      else                     dbg = roi;
      // 4x nearest-neighbor so individual pixels stay sharp under the marks.
      const int scale = 4;
      cv::Mat up;
      cv::resize(dbg, up, cv::Size(dbg.cols * scale, dbg.rows * scale), 0, 0, cv::INTER_NEAREST);
      auto mapPt = [&](const acv_XY &p) {
        return cv::Point2f((float)((p.x - x0) * scale), (float)((p.y - y0) * scale));
      };
      auto drawCross = [&](cv::Mat &im, cv::Point2f c, int sz, cv::Scalar col, int thick) {
        cv::line(im, cv::Point(c.x - sz, c.y), cv::Point(c.x + sz, c.y), col, thick, cv::LINE_AA);
        cv::line(im, cv::Point(c.x, c.y - sz), cv::Point(c.x, c.y + sz), col, thick, cv::LINE_AA);
      };
      // Red search line.
      cv::line(up, mapPt(lineDef.p0), mapPt(lineDef.p1), cv::Scalar(0,0,255), 1, cv::LINE_AA);
      // Hits: green cross (success) / gray cross (missed).
      for (const auto &h : Report.cal_hits) {
        cv::Scalar col = (h.status == 2) ? cv::Scalar(0,255,0) : cv::Scalar(140,140,140);
        drawCross(up, mapPt(h.pt), 10, col, 2);
      }
      // Fitted line in cyan.
      if (Report.status == FeatureReport_sig360_circle_line_single::STATUS_SUCCESS)
        cv::line(up, mapPt(Report.line.end_pt1), mapPt(Report.line.end_pt2),
                 cv::Scalar(255,200,0), 1, cv::LINE_AA);
      char path[256];
      snprintf(path, sizeof(path), "/tmp/caliper_dbg_line_%s.png",
               (lineDef.name[0] == '\0') ? "unnamed" : lineDef.name);
      for (char *p = path + strlen("/tmp/caliper_dbg_line_"); *p; p++)
        if (*p == '/' || *p == ' ') *p = '_';
      try { cv::imwrite(path, up); LOGI("caliper dbg dumped: %s (crop %dx%d ->4x)",
                                        path, x1 - x0, y1 - y0); }
      catch (const cv::Exception &ex) { LOGE("caliper dbg imwrite: %s", ex.what()); }
    }
    dbg_skip:;
  }
  // Restore lineDef p0/p1 to the original convention (we swapped them above
  // when flip_f<0) and flip the outputs derived from the swapped ordering so
  // callers see line_vec / end_pt1 / end_pt2 in the original p0->p1 frame.
  if (flip_f < 0) {
    lineDef.p0 = p0_orig; lineDef.p1 = p1_orig;
    Report.line.line.line_vec.x = -Report.line.line.line_vec.x;
    Report.line.line.line_vec.y = -Report.line.line.line_vec.y;
    std::swap(Report.line.end_pt1, Report.line.end_pt2);
  }
  return Report;
}

FeatureReport_lineReport FeatureManager_sig360_circle_line::LineMatching_ReportGen(
  featureDef_line *plineDef,edgeTracking &eT,
  acv_XY calibCen,float mmpp,float cached_cos,float cached_sin,float flip_f)
{
  featureDef_line lineDef=*plineDef;

  // LOGI("p0:%f %f , p1:%f %f",line.p0.x,line.p0.y,line.p1.x,line.p1.y);

  acv_XY l0_raw = lineDef.p0, l1_raw = lineDef.p1;
  lineDef.p0=cm.convert(lineDef.p0);
  lineDef.p1=cm.convert(lineDef.p1);
  // Morph effectiveness test (window follow): does the caliper window rotate/track
  // the deformed edge? Compares the morphed endpoints + line angle against the
  // ground-truth-deformed endpoints. off_* = endpoint error (mm); dang_* = line
  // ANGLE error (deg) -> directly measures the photo's "red box must tilt to follow".
  if (synth_field_enabled()) {
    acv_XY d0 = synth_morph_field(l0_raw), d1 = synth_morph_field(l1_raw);
    acv_XY t0 = acv_XY(l0_raw.x + d0.x, l0_raw.y + d0.y);
    acv_XY t1 = acv_XY(l1_raw.x + d1.x, l1_raw.y + d1.y);
    auto ang = [](acv_XY a, acv_XY b){ return (float)(atan2(b.y - a.y, b.x - a.x) * 180.0 / 3.14159265358979323846); };
    auto dabs = [](acv_XY a, acv_XY b){ return sqrtf((a.x-b.x)*(a.x-b.x)+(a.y-b.y)*(a.y-b.y)); };
    float a_true = ang(t0, t1), a_morph = ang(lineDef.p0, lineDef.p1), a_raw = ang(l0_raw, l1_raw);
    auto wrap = [](float e){ while(e>180)e-=360; while(e<-180)e+=360; return e; };
    fprintf(stderr, "[MORPHTEST] line id=%d off_nomorph=(%.4f,%.4f) off_morph=(%.4f,%.4f) "
            "dang_nomorph=%.3f dang_morph=%.3f (deg)\n",
            lineDef.id, dabs(l0_raw,t0), dabs(l1_raw,t1), dabs(lineDef.p0,t0), dabs(lineDef.p1,t1),
            wrap(a_raw - a_true), wrap(a_morph - a_true));
  }

  lineDef.p0 = TemplateDomain_TO_PixDomain(lineDef.p0, cached_sin, cached_cos, flip_f, calibCen, mmpp);
  lineDef.p1 = TemplateDomain_TO_PixDomain(lineDef.p1, cached_sin, cached_cos, flip_f, calibCen, mmpp);
  LOGV("p0:%f %f, p1:%f,%f",
    lineDef.p0.x,lineDef.p0.y,
    lineDef.p1.x,lineDef.p1.y);
      // acv_XY mid=acvVecMult(acvVecAdd(line.p0,line.p1), 0.5);//Just for testing
      // line.p0 = acvVecAdd(acvVecMult(acvVecSub(line.p0,mid), 0.5),mid);
      // line.p1 = acvVecAdd(acvVecMult(acvVecSub(line.p1,mid), 0.5),mid);

  lineDef = lineDefDataPrep(lineDef);
  
  acv_Line line_cand;
  line_cand.line_vec = lineDef.lineTar.line_vec;
  line_cand.line_anchor = lineDef.lineTar.line_anchor;
  lineDef.initMatchingMargin /= mmpp;
  // Caliper sub-params (def-file unit: mm) -> px for the matching engine,
  // matching the rest of the def schema (pt1/pt2/margin are also mm-in-def
  // and px-after-conversion). Sentinels (cal_length=-1 "use margin",
  // cal_step=-1 "use 1px") are left alone.
  if (lineDef.locating == 1) {
    const float _w_mm = lineDef.cal_width, _l_mm = lineDef.cal_length;
    lineDef.cal_width /= mmpp;
    if (lineDef.cal_length > 0) lineDef.cal_length /= mmpp;
    if (lineDef.cal_step   > 0) lineDef.cal_step   /= mmpp;
    if (lineDef.cal_max_error > 0) lineDef.cal_max_error /= mmpp;
    // Same guard as the circle path: a caliper larger than the picture is a
    // units typo, not a setting (CAVEATS §N). Loud, then capped at the image edge.
    const cv::Mat &_img = eT.getImageCv();
    const float _lim = (float)std::max(_img.cols, _img.rows);
    if (_img.cols > 0 && (lineDef.cal_width > _lim || lineDef.cal_length > _lim))
    {
      LOGE_EVERY_N(50, "line id=%d: caliper width %.0f px / length %.0f px exceeds the image (%dx%d) "
                   "-- def caliper.width/length are in mm (%.2f / %.2f); typo? capped to the image "
                   "edge (1 line in 50)", lineDef.id, lineDef.cal_width, lineDef.cal_length,
                   _img.cols, _img.rows, _w_mm, _l_mm);
      if (lineDef.cal_width  > _lim) lineDef.cal_width  = _lim;
      if (lineDef.cal_length > _lim) lineDef.cal_length = _lim;
    }
  }

  // LOGI("initMatchingMargin:%f MatchingMarginX:%f",initMatchingMargin,MatchingMarginX);
  FeatureReport_lineReport Report;
  if (lineDef.locating == 1) // caliper/section locating (px-unit report)
    Report = LineMatching_caliper(lineDef, eT, flip_f);
  else
    Report = SingleMatching_line(
                      &lineDef, eT, 1/mmpp,
                      line_cand, edge_grid, flip_f, tmp_points, m_sections);
  

  Report.line.end_pt1 = acvVecMult(Report.line.end_pt1, mmpp);
  Report.line.end_pt2 = acvVecMult(Report.line.end_pt2, mmpp);
  Report.line.line.line_anchor = acvVecMult(Report.line.line.line_anchor, mmpp);
  Report.line.s = Report.line.s * mmpp;
  // Caliper hits go all the way back to OBJECT-FRAME mm (def coord system),
  // unlike end_pt1/pt2 which stay in image-mm. This lets consumers compare
  // hit positions directly to def shape.pt1/pt2 without applying the
  // inspection cx/cy/rotate inverse themselves. Apply to ALL hits — missed
  // entries carry the caliper's nominal anchor (stored by Caliper.cpp) so
  // the WebUI overlay can mark where each miss happened.
  for (auto &h : Report.cal_hits)
    h.pt = PixDomain_TO_TemplateDomain(h.pt, cached_sin, cached_cos, flip_f, calibCen, mmpp);
  Report.def=plineDef;
  return Report;
}



FeatureReport_objDetectReport FeatureManager_sig360_circle_line::ObjDetect_ReportGen(
  featureDef_objDetect *def, edgeTracking &eT,
  acv_XY calibCen, float mmpp, float cached_cos, float cached_sin, float flip_f)
{
  FeatureReport_objDetectReport rep = {};
  rep.def = def;
  rep.status = FeatureReport_sig360_circle_line_single::STATUS_NA;
  if (mmpp <= 0) return rep;

  // Region placement: center + (sin,cos,flip). ignore_translation pins to the teach
  // (def_image_reg) image position; ignore_rotation keeps it axis-aligned; otherwise
  // the live located pose. (Matches the mask -reg convention used at train time.)
  acv_XY center = calibCen;
  if (def->ignore_translation && has_reg)
    center = acv_XY(reg_center_mm.x / mmpp, reg_center_mm.y / mmpp);
  float s_, c_, f_;
  if (def->ignore_rotation) { s_ = 0.0f; c_ = 1.0f; f_ = 1.0f; }
  else if (def->ignore_translation && has_reg)
    { s_ = -sinf(reg_angle_rad); c_ = cosf(reg_angle_rad); f_ = reg_flipped ? -1.0f : 1.0f; }
  else { s_ = cached_sin; c_ = cached_cos; f_ = flip_f; }

  cv::Mat img = eT.getImageCv();
  if (img.empty()) return rep;
  cv::Mat gray;
  if (img.channels() == 1) gray = img; else cv::extractChannel(img, gray, 0);
  acv_XY off = eT.getImgOffset();

  // 4 object-frame corners (axis-aligned rect pt1..pt2) -> image px.
  acv_XY cm[4] = { {def->pt1.x, def->pt1.y}, {def->pt2.x, def->pt1.y},
                   {def->pt2.x, def->pt2.y}, {def->pt1.x, def->pt2.y} };
  std::vector<cv::Point> poly(4);
  float minx = 1e9f, miny = 1e9f, maxx = -1e9f, maxy = -1e9f;
  for (int k = 0; k < 4; k++)
  {
    rep.corner[k] = cm[k];
    acv_XY px = TemplateDomain_TO_PixDomain(cm[k], s_, c_, f_, center, mmpp);
    float gx = px.x - off.x, gy = px.y - off.y;
    poly[k] = cv::Point((int)lround(gx), (int)lround(gy));
    minx = std::min(minx, gx); maxx = std::max(maxx, gx);
    miny = std::min(miny, gy); maxy = std::max(maxy, gy);
  }
  // A non-finite corner (NaN pose) makes the float->int casts UB and the
  // rectangle arithmetic meaningless; there is nothing to measure then.
  // (the 1e7 bound also keeps the int rect arithmetic below from overflowing)
  const float BB_LIMIT = 1e7f;
  if (!std::isfinite(minx) || !std::isfinite(miny) ||
      !std::isfinite(maxx) || !std::isfinite(maxy) ||
      fabsf(minx) > BB_LIMIT || fabsf(miny) > BB_LIMIT ||
      fabsf(maxx) > BB_LIMIT || fabsf(maxy) > BB_LIMIT) return rep;
  cv::Rect bb((int)floorf(minx), (int)floorf(miny),
              (int)ceilf(maxx - minx) + 1, (int)ceilf(maxy - miny) + 1);
  bb &= cv::Rect(0, 0, gray.cols, gray.rows);
  if (bb.width < 2 || bb.height < 2) return rep;   // region off-image

  cv::Mat crop = gray(bb).clone();
  cv::Mat mask = cv::Mat::zeros(bb.size(), CV_8U);
  std::vector<cv::Point> cpoly(4);
  for (int k = 0; k < 4; k++) cpoly[k] = cv::Point(poly[k].x - bb.x, poly[k].y - bb.y);
  std::vector<std::vector<cv::Point>> polys{cpoly};
  cv::fillPoly(mask, polys, cv::Scalar(255));
  if (cv::countNonZero(mask) < 1) return rep;

  // --- dark area, measured at FULL resolution and before any downsample ---
  //
  // The order matters and it is not an optimisation detail. INTER_AREA averages,
  // so a 2px speck seen through downsample:4 comes out at 1/16 of its contrast and
  // walks straight back over the threshold -- the one thing this measurement exists
  // to catch would be erased by the setting that exists to make it fast. One
  // threshold + countNonZero over the crop is cheap enough not to need the help.
  rep.dark_ratio = rep.dark_area_mm2 = std::nanf("");
  if (!std::isnan(def->dark_thresh))
  {
    cv::Mat dark;
    cv::threshold(crop, dark, (double)def->dark_thresh, 255.0, cv::THRESH_BINARY_INV);
    cv::bitwise_and(dark, mask, dark);           // only inside the region polygon
    int dark_px   = cv::countNonZero(dark);
    int region_px = cv::countNonZero(mask);
    rep.dark_ratio    = (float)dark_px / (float)region_px;
    rep.dark_area_mm2 = (float)(dark_px * (double)mmpp * (double)mmpp);
  }

  // Optional region downsample for speed: shrink crop (averaging) + mask before stats.
  // mean stays ~constant; max shrinks and the Sobel scale changes (accepted tradeoff).
  if (def->downsample > 1 && crop.cols > def->downsample && crop.rows > def->downsample)
  {
    int dw = std::max(1, crop.cols / def->downsample);
    int dh = std::max(1, crop.rows / def->downsample);
    cv::Mat cs, ms;
    cv::resize(crop, cs, cv::Size(dw, dh), 0, 0, cv::INTER_AREA);
    cv::resize(mask, ms, cv::Size(dw, dh), 0, 0, cv::INTER_NEAREST);
    crop = cs; mask = ms;
    if (cv::countNonZero(mask) < 1) return rep;
  }

  // brightness mean/max over the masked region.
  double bmin, bmax; cv::Point pl;
  cv::minMaxLoc(crop, &bmin, &bmax, &pl, &pl, mask);
  rep.bright_mean = (float)cv::mean(crop, mask)[0];
  rep.bright_max  = (float)bmax;

  // Sobel-edge magnitude (sqrt(dx^2+dy^2)) mean/max over the mask.
  cv::Mat dx, dy, mag;
  cv::Sobel(crop, dx, CV_32F, 1, 0, 3);
  cv::Sobel(crop, dy, CV_32F, 0, 1, 3);
  cv::magnitude(dx, dy, mag);
  double emin, emax;
  cv::minMaxLoc(mag, &emin, &emax, &pl, &pl, mask);
  rep.edge_mean = (float)cv::mean(mag, mask)[0];
  rep.edge_max  = (float)emax;

  // Self-judge: violated bound -> def->on_fail, else SUCCESS.
  //
  // on_fail is NA by default, and that default is the whole point of the region.
  // A clean-space region that has gone dirty usually means something is lying in
  // the field of view -- the measurement of THIS part is no longer trustworthy,
  // which is not the same claim as "this part is bad". NA leaves the part
  // unactuated so it comes round again and gets measured on a clean field; only a
  // region the operator explicitly marked on_fail:"ng" ejects.
  int st = FeatureReport_sig360_circle_line_single::STATUS_SUCCESS;
  auto chk = [&](float v, float lo, float hi) {
    if (std::isnan(v)) return;                   // measurement not taken
    if (!std::isnan(lo) && v < lo) st = def->on_fail;
    if (!std::isnan(hi) && v > hi) st = def->on_fail;
  };
  chk(rep.bright_mean, def->bright_mean_min, def->bright_mean_max);
  chk(rep.bright_max,  def->bright_max_min,  def->bright_max_max);
  chk(rep.edge_mean,   def->edge_mean_min,   def->edge_mean_max);
  chk(rep.edge_max,    def->edge_max_min,    def->edge_max_max);
  chk(rep.dark_ratio,  def->dark_ratio_min,  def->dark_ratio_max);
  chk(rep.dark_area_mm2, def->dark_area_min, def->dark_area_max);
  rep.status = st;
  return rep;
}

int FeatureManager_sig360_circle_line::TreeExecution(
  FeatureReport_sig360_circle_line_single &singleReport,
  edgeTracking &eT,
  acv_XY calibCen,float mmpp,float cached_cos,float cached_sin,float flip_f)
{
  // obj_detect regions (independent of the dimensional tree).
  for (size_t i = 0; i < singleReport.detectedObjDetects->size(); i++)
  {
    FeatureReport_objDetectReport &r = (*singleReport.detectedObjDetects)[i];
    r = ObjDetect_ReportGen(r.def, eT, calibCen, mmpp, cached_cos, cached_sin, flip_f);
  }

  for(int i=0;i<singleReport.detectedLines->size();i++)
  {
    TreeExecution((*singleReport.detectedLines)[i].def->id,
      singleReport,eT,
      calibCen, mmpp,cached_cos, cached_sin, flip_f);
  }
  
  for(int i=0;i<singleReport.detectedCircles->size();i++)
  {
    TreeExecution((*singleReport.detectedCircles)[i].def->id,
      singleReport,eT,
      calibCen, mmpp,cached_cos, cached_sin, flip_f);



  }
  
  for(int i=0;i<singleReport.detectedAuxPoints->size();i++)
  {
    TreeExecution((*singleReport.detectedAuxPoints)[i].def->id,
      singleReport,eT,
      calibCen, mmpp,cached_cos, cached_sin, flip_f);
      }
  for(int i=0;i<singleReport.detectedSearchPoints->size();i++)
  {
    TreeExecution((*singleReport.detectedSearchPoints)[i].def->id,
      singleReport,eT,
      calibCen, mmpp,cached_cos, cached_sin, flip_f);}
  
  for(int i=0;i<singleReport.judgeReports->size();i++)
  {
    TreeExecution((*singleReport.judgeReports)[i].def->id,
      singleReport,eT,
      calibCen, mmpp,cached_cos, cached_sin, flip_f);}
  return 0;
}

int FeatureManager_sig360_circle_line::TreeExecution(int id,
  FeatureReport_sig360_circle_line_single &singleReport,
  edgeTracking &eT,
  acv_XY calibCen,float mmpp,float cached_cos,float cached_sin,float flip_f)
{
  bool doPrintDBG=false;
  if(doPrintDBG)LOGI("ID:%d",id);

  
  for(int i=0;i<singleReport.detectedLines->size();i++)
  {
    FeatureReport_lineReport &rep=(*singleReport.detectedLines)[i];
    
    if(rep.def->id!=id )continue;
    if(rep.status!=FeatureReport_sig360_circle_line_single::STATUS_UNSET)
    {
      if(doPrintDBG)LOGI("=>LI:%d:%d",id,rep.status);
      return rep.status;
    }
    rep.status = FeatureReport_sig360_circle_line_single::STATUS_NA; // in-progress: cyclic re-entry returns NA

    if (rep.def->aux_pt1_id >= 0 && rep.def->aux_pt2_id >= 0)
    {
      // The line through two located points. The points come first (they may
      // be search points, crossings, or arc centres that have not run yet),
      // then the line is built, never searched. NA when either point is NA or
      // the two coincide -- a line through one point is not a line.
      featureDef_line *def = rep.def;
      TreeExecution(def->aux_pt1_id, singleReport, eT, calibCen, mmpp, cached_cos, cached_sin, flip_f);
      TreeExecution(def->aux_pt2_id, singleReport, eT, calibCen, mmpp, cached_cos, cached_sin, flip_f);
      acv_XY pa, pb;
      const int ra = ParseLocatePosition(singleReport, def->aux_pt1_id, &pa);
      const int rb = ParseLocatePosition(singleReport, def->aux_pt2_id, &pb);
      rep.cal_hits.clear();
      rep.line = acv_LineFit{};
      if (ra == 0 && rb == 0 && std::isfinite(pa.x) && std::isfinite(pa.y) &&
          std::isfinite(pb.x) && std::isfinite(pb.y) && std::hypot(pb.x - pa.x, pb.y - pa.y) > 1e-6f)
      {
        const float L = std::hypot(pb.x - pa.x, pb.y - pa.y);
        rep.line.line.line_anchor = pa;
        rep.line.line.line_vec = acv_XY((pb.x - pa.x) / L, (pb.y - pa.y) / L);
        rep.line.end_pt1 = pa;
        rep.line.end_pt2 = pb;
        rep.line.matching_pts = 2;
        rep.line.s = 0; rep.line.confidence = 0;
        rep.status = FeatureReport_sig360_circle_line_single::STATUS_SUCCESS;
      }
      else
      {
        LOGI_EVERY_N(100, "aux_line id=%d: point %d (%s) / point %d (%s) -- NA", def->id,
                     def->aux_pt1_id, ra == 0 ? "ok" : "NA", def->aux_pt2_id, rb == 0 ? "ok" : "NA");
      }
      if(doPrintDBG)LOGI("AL:%d:%d",id,rep.status);
      return rep.status;
    }

    rep= LineMatching_ReportGen(
      rep.def,eT,
      calibCen, mmpp, cached_cos, cached_sin, flip_f);

    if(doPrintDBG)LOGI("LI:%d:%d",id,rep.status);
    return rep.status;
    
  }
  for(int i=0;i<singleReport.detectedCircles->size();i++)
  {
    FeatureReport_circleReport &rep=(*singleReport.detectedCircles)[i];

    if(rep.def->id!=id)continue;
    if(rep.status!=FeatureReport_sig360_circle_line_single::STATUS_UNSET)
    {
      if(doPrintDBG)LOGI("=>CI:%d:%d",id,rep.status);
      return rep.status;
    }
    rep.status = FeatureReport_sig360_circle_line_single::STATUS_NA; // in-progress: cyclic re-entry returns NA

    rep=CircleMatching_ReportGen(
        rep.def,
        eT,
        calibCen,mmpp,cached_cos,cached_sin,flip_f);
    if(doPrintDBG)LOGI("CI:%d:%d",id,rep.status);
    return rep.status;
  
  }
  
  for(int i=0;i<singleReport.detectedAuxPoints->size();i++)
  {
    FeatureReport_auxPointReport &rep=(*singleReport.detectedAuxPoints)[i];

    if(rep.def->id!=id)continue;
    if(rep.status!=FeatureReport_sig360_circle_line_single::STATUS_UNSET)
    {
      if(doPrintDBG)LOGI("=>AP:%d:%d",id,rep.status);
      return rep.status;
    }
    rep.status = FeatureReport_sig360_circle_line_single::STATUS_NA; // in-progress: cyclic re-entry returns NA

    switch(rep.def->subtype)
    {
      case featureDef_auxPoint::lineCross:
      {
        int id1_status=
          TreeExecution(rep.def->data.lineCross.line1_id,
            singleReport,eT,
            calibCen, mmpp,cached_cos, cached_sin, flip_f);

        int id2_status=
          TreeExecution(rep.def->data.lineCross.line2_id,
            singleReport,eT,
            calibCen, mmpp,cached_cos, cached_sin, flip_f);
        
        break;
      }
      
      case featureDef_auxPoint::centre:
      {
        int id1_status=
          TreeExecution(rep.def->data.centre.obj1_id,
            singleReport,eT,
            calibCen, mmpp,cached_cos, cached_sin, flip_f);
        break;
      }
    }



    rep = APointMatching_ReportGen(rep.def,singleReport, cached_sin, cached_cos, flip_f);
    if(doPrintDBG)LOGI("AP:%d:%d",id,rep.status);
    return rep.status;
  
  }
  
  for(int i=0;i<singleReport.detectedSearchPoints->size();i++)
  {
    FeatureReport_searchPointReport &rep=(*singleReport.detectedSearchPoints)[i];
    if(rep.def->id!=id)continue;
    if(rep.status!=FeatureReport_sig360_circle_line_single::STATUS_UNSET)
    {
      
      if(doPrintDBG)LOGI("=>SP:%d:%d",id,rep.status);
      return rep.status;
    }
    rep.status = FeatureReport_sig360_circle_line_single::STATUS_NA; // in-progress: cyclic re-entry returns NA


    switch(rep.def->subtype)
    {
      case featureDef_searchPoint::anglefollow :
      {
        int id1_status=
          TreeExecution(rep.def->data.anglefollow.target_id,
            singleReport,eT,
            calibCen, mmpp,cached_cos, cached_sin, flip_f);

        break;
      }
    }


    rep=
      SPointMatching_ReportGen(
        rep.def,
        singleReport,
        eT,
        calibCen,mmpp,cached_cos,cached_sin,flip_f);


    if(doPrintDBG)LOGI("SP:%d:%d",id,rep.status);
    return rep.status;
    
  }
  
  for(int i=0;i<singleReport.judgeReports->size();i++)
  {
    FeatureReport_judgeReport &rep=(*singleReport.judgeReports)[i];
    if(rep.def->id!=id)continue;
    
    if(rep.status!=FeatureReport_sig360_circle_line_single::STATUS_UNSET)
    {
      if(doPrintDBG)LOGI("=>JU:%d:%d",id,rep.status);
      return rep.status;
    }
    rep.status = FeatureReport_sig360_circle_line_single::STATUS_NA; // in-progress: cyclic re-entry returns NA

    if(rep.def->OBJ1_id>=0){
      TreeExecution(rep.def->OBJ1_id,
        singleReport,eT,
        calibCen, mmpp,cached_cos, cached_sin, flip_f);
    }
    if(rep.def->OBJ2_id>=0){
      TreeExecution(rep.def->OBJ2_id,
        singleReport,eT,
        calibCen, mmpp,cached_cos, cached_sin, flip_f);
    }
    // The reference line is a dependency like the two above. Orientation judges
    // run before the rest of the tree and used to read it unmeasured.
    if(rep.def->ref_baseLine_id>=0){
      TreeExecution(rep.def->ref_baseLine_id,
        singleReport,eT,
        calibCen, mmpp,cached_cos, cached_sin, flip_f);
    }


    if(rep.def->id==id)
    {
      switch(rep.def->measure_type )
      {
        case FeatureReport_judgeDef::ANGLE:
        break;
        case FeatureReport_judgeDef::DISTANCE:
        break;
        case FeatureReport_judgeDef::RADIUS:
        break;
        case FeatureReport_judgeDef::CALC:
          for (int j = 0; j < rep.def->data.CALC.post_exp.size(); j++)
          {
            const string post_exp = rep.def->data.CALC.post_exp[j];
            //LOGI("post_exp[%d]:%s",i,post_exp.c_str());

            int id_exp = parse_CALC_Id(post_exp.c_str());
            if (id_exp >= 0)
            {
              // LOGI("C_EXP[%d] __ID:%d  << %s",j,id_exp,post_exp.c_str());
              TreeExecution(id_exp,
                singleReport,eT,
                calibCen, mmpp,cached_cos, cached_sin, flip_f);
            }
          }
        break;
        case FeatureReport_judgeDef::ROUGHNESS:
          
        break;
        case FeatureReport_judgeDef::CIRCLE_INFO:
          
        break;
    //         NA,
    // AREA,
    // SIGMA,
    // DISTANCE,
    // RADIUS,
    // CALC,
    // CIRCLE_INFO,
    // ROUGHNESS,
      }





      rep= Judge_ReportGen(
        rep.def,
        singleReport, cached_sin, cached_cos, flip_f);
  
      // LOGI("JU:%d:%d",id,rep.status);

      return rep.status;




    }
  }
  return FeatureReport_sig360_circle_line_single::STATUS_UNSET;
}



void RESET_REPORT(FeatureReport_sig360_circle_line_single &srep)
{

    vector<FeatureReport_circleReport> &detectedCircles = *srep.detectedCircles;
    vector<FeatureReport_lineReport> &detectedLines = *srep.detectedLines;

    vector<FeatureReport_auxPointReport> &detectedAuxPoints = *srep.detectedAuxPoints;
    vector<FeatureReport_searchPointReport> &detectedSearchPoints = *srep.detectedSearchPoints;
    vector<FeatureReport_judgeReport> &judgeReports = *srep.judgeReports;
    for (int j = 0; j < detectedLines.size(); j++)
    {
      detectedLines[j].status=FeatureReport_sig360_circle_line_single::STATUS_UNSET;
    }
    for (int j = 0; j < detectedCircles.size(); j++)
    {
      detectedCircles[j].status=FeatureReport_sig360_circle_line_single::STATUS_UNSET;
    }
    for (int j = 0; j < judgeReports.size(); j++)
    {
      judgeReports[j].status=FeatureReport_sig360_circle_line_single::STATUS_UNSET;
    }
    for (int j = 0; j < detectedAuxPoints.size(); j++)
    {
      detectedAuxPoints[j].status=FeatureReport_sig360_circle_line_single::STATUS_UNSET;
    }
    for (int j = 0; j < detectedSearchPoints.size(); j++)
    {
      detectedSearchPoints[j].status=FeatureReport_sig360_circle_line_single::STATUS_UNSET;
    }
}

void SET_UNSET_REPORT_NA(FeatureReport_sig360_circle_line_single &srep)
{

    vector<FeatureReport_circleReport> &detectedCircles = *srep.detectedCircles;
    vector<FeatureReport_lineReport> &detectedLines = *srep.detectedLines;

    vector<FeatureReport_auxPointReport> &detectedAuxPoints = *srep.detectedAuxPoints;
    vector<FeatureReport_searchPointReport> &detectedSearchPoints = *srep.detectedSearchPoints;
    vector<FeatureReport_judgeReport> &judgeReports = *srep.judgeReports;
    for (int j = 0; j < detectedLines.size(); j++)
    {
      if(detectedLines[j].status==FeatureReport_sig360_circle_line_single::STATUS_UNSET)
        detectedLines[j].status=FeatureReport_sig360_circle_line_single::STATUS_NA;
    }
    for (int j = 0; j < detectedCircles.size(); j++)
    {
      if(detectedCircles[j].status==FeatureReport_sig360_circle_line_single::STATUS_UNSET)
        detectedCircles[j].status=FeatureReport_sig360_circle_line_single::STATUS_NA;
    }
    for (int j = 0; j < judgeReports.size(); j++)
    {
      if(judgeReports[j].status==FeatureReport_sig360_circle_line_single::STATUS_UNSET)
        judgeReports[j].status=FeatureReport_sig360_circle_line_single::STATUS_NA;
    }
    for (int j = 0; j < detectedAuxPoints.size(); j++)
    {
      if(detectedAuxPoints[j].status==FeatureReport_sig360_circle_line_single::STATUS_UNSET)
        detectedAuxPoints[j].status=FeatureReport_sig360_circle_line_single::STATUS_NA;
    }
    for (int j = 0; j < detectedSearchPoints.size(); j++)
    {
      if(detectedSearchPoints[j].status==FeatureReport_sig360_circle_line_single::STATUS_UNSET)
        detectedSearchPoints[j].status=FeatureReport_sig360_circle_line_single::STATUS_NA;
    }
}

// Record a locate MISS on the container report, keeping the CLOSEST one.
//
// MORPH_DUMP=1: what the morph was given and what it does with it, per anchor.
// The solve is silent, and when it produces a warp that throws every caliper
// off the part there is otherwise nothing in the record to say whether the
// anchors or the fit are at fault. Called from both matching paths.
static void morph_dump(ConstrainMap &cm, const std::vector<featureDef_searchPoint> &searchPointList, int k)
{
  if (!getenv("MORPH_DUMP")) return;
  {
    fprintf(stderr, "[MORPH] iter=%d mode=%d valid=%d tps_valid=%d\n", k, cm.mode, cm.valid_count, (int)cm.tps_valid);
    for (size_t j = 0; j < cm.anchorPairs.size(); j++)
    {
      const auto &p = cm.anchorPairs[j];
      if (p.to.x != p.to.x) continue;
      acv_XY c = cm.convert(p.from);
      fprintf(stderr, "[MORPH]  sp=%d from=(%.3f,%.3f) to=(%.3f,%.3f) d=(%+.3f,%+.3f) n=(%.2f,%.2f) w=%.1f/%.1f  conv(from)=(%.3f,%.3f)\n",
              (j < searchPointList.size()) ? searchPointList[j].id : -1,
              p.from.x, p.from.y, p.to.x, p.to.y, p.to.x - p.from.x, p.to.y - p.from.y,
              p.constrainVector.x, p.constrainVector.y, p.weight, p.w_minor, c.x, c.y);
    }
    for (size_t j = 0; j < cm.anchorPairs.size(); j++)
    {
      const auto &p = cm.anchorPairs[j];
      if (p.to.x == p.to.x) continue;
      acv_XY c = cm.convert(p.from);
      fprintf(stderr, "[MORPH]  sp=%d (not anchor) from=(%.3f,%.3f) conv=(%.3f,%.3f) shift=%.3f mm\n",
              (j < searchPointList.size()) ? searchPointList[j].id : -1, p.from.x, p.from.y, c.x, c.y, acvDistance(c, p.from));
    }
  }
}

// SingleMatching runs per candidate region, so most frames produce several
// misses. The best of them is the useful one: it is the answer to "how far off
// was it", and a run that reports the last candidate instead reports whichever
// blob happened to be enumerated last.
void FeatureManager_sig360_circle_line::noteLocateMiss(float best, float thres,
                                                       const char *reason)
{
  auto &L = report.data.sig360_circle_line.locate;
  L.candidates++;
  // L.best starts as NaN, and NaN fails every comparison -- so test for it
  // explicitly rather than relying on `best > NaN`, which is false and would
  // discard the first miss instead of taking it.
  const bool haveBest = (L.best == L.best);
  if (haveBest && !(best > L.best)) return;
  L.best = best; L.thres = thres;
  snprintf(L.code, sizeof(L.code), "below_thres");
  snprintf(L.reason, sizeof(L.reason), "%s", reason);
}

int FeatureManager_sig360_circle_line::SingleMatching(int lableIdx, acv_LabeledData *ldData,
                                                      int grid_size, ContourFetch &edge_grid, int scanline_skip, FeatureManager_BacPac *bacpac,
                                                      FeatureReport_sig360_circle_line_single &singleReport,
                                                      vector<ContourFetch::ptInfo> &tmp_points, vector<ContourFetch::contourMatchSec> &m_sections)
{
  drawDraw = false;

  vector<FeatureReport_circleReport> &detectedCircles = *singleReport.detectedCircles;
  vector<FeatureReport_lineReport> &detectedLines = *singleReport.detectedLines;

  vector<FeatureReport_auxPointReport> &detectedAuxPoints = *singleReport.detectedAuxPoints;
  vector<FeatureReport_searchPointReport> &detectedSearchPoints = *singleReport.detectedSearchPoints;
  vector<FeatureReport_objDetectReport> &detectedObjDetects = *singleReport.detectedObjDetects;
  vector<FeatureReport_judgeReport> &judgeReports = *singleReport.judgeReports;

  cv::Mat _eT_cv = p_cropImg_cv;
  edgeTracking eT(_eT_cv, cropOffset, bacpac);
  // acvDrawCrossX(originalImage,
  //   calibCen.x, calibCen.y,
  //   3, 3);

  bool drawDBG_IMG = false;
  float thres = 80; //OTSU_Threshold(*smoothedImg, &ldData[i], 3);
  //LOGV("OTSU_Threshold:%f", thres);
  float minErr=__FLT_MAX__;
  float ignoreErr = 100000;
  bool isInv = false;
  float angle = NAN;
  vector<acv_XY> minMatchErr;
  vector<acv_XY> minMatchErr_bk;
  float globeMinErr_ALL=ignoreErr;



  {

    int scanWidth = 10;
    int sparseScanLen = 360 / scanWidth;

    // Both v1 and v2 use the same FFT-based angle search (xrefine). The v2
    // centroid iteration (xrefine_v2_centroidIter) is disabled: it added no
    // final-output benefit (the downstream anchor/morph already refines
    // orientation), was the source of the symmetric-lobe jump, and was the
    // slowest path. v2's only remaining distinction is the morph-boundary
    // dual-sig signature. (The centroid-iter function is kept for reference.)
    if (matching_face >= 0)
      xrefine(feature_signature, tmp_signature, 36 / 3, minMatchErr, false, 10, 5, 0.5);
    if (matching_face <= 0)
      xrefine(feature_signature, tmp_signature, 36 / 3, minMatchErr_bk, true, 10, 5, 0.5);

    float matching_angle_margin = this->matching_angle_margin;
    // if(matching_angle_margin>M_PI-0.0001)
    // {
    //   matching_angle_margin=M_PI-0.0001;
    // }
    // minMatchErr[0].y=0.01;

    const bool dbgSig = (getenv("SIGCAND_DUMP") != NULL);
    if (dbgSig) fprintf(stderr, "[SIGCAND] === front candidates (matching_face=%d) ===\n", this->matching_face);
    float globeMinErr=ignoreErr;
    for (int i = 0; i < minMatchErr.size(); i++)
    {
      float preErr = minMatchErr[i].y;

      
      if(globeMinErr>preErr)
      {
        globeMinErr=preErr;
      }
      if (matching_angle_margin < M_PI - 0.001 && isAngleInRegion(minMatchErr[i].x * M_PI / 180, this->matching_angle_offset - matching_angle_margin, this->matching_angle_offset + matching_angle_margin))
      {
        minMatchErr[i].y = ignoreErr;
      }
      else
      {
        if(minErr>preErr)
        {
          minErr=preErr;
        }
      }
      LOGV("F %f: %f>%f", minMatchErr[i].x, preErr, minMatchErr[i].y);
      if (dbgSig) {
        float sim = 1 - SigMatchErrorNormalize(preErr, feature_signature);
        fprintf(stderr, "[SIGCAND] F[%2d] ang=%7.2f deg  err=%.6f  sim=%.6f  %s\n",
                i, minMatchErr[i].x, preErr, sim,
                (minMatchErr[i].y >= ignoreErr) ? "(rejected by angle_margin)" : "");
      }
      // minMatchErr[i].y+=0.005723;
    }

    if (dbgSig) fprintf(stderr, "[SIGCAND] === back candidates (skipped when matching_face=1) ===\n");
    float globeMinErr_bk=ignoreErr;
    for (int i = 0; i < minMatchErr_bk.size(); i++)
    {
      float preErr = minMatchErr_bk[i].y;
      float angle = minMatchErr_bk[i].x * M_PI / 180 + M_PI; //the flip is along X axis, but in practice the flip should(in practice sense) be along Y axis
      
      
      
      if(globeMinErr_bk>preErr)
      {
        globeMinErr_bk=preErr;
      }
      if (matching_angle_margin < M_PI - 0.001 && isAngleInRegion(angle, this->matching_angle_offset - matching_angle_margin, this->matching_angle_offset + matching_angle_margin))
      {
        minMatchErr_bk[i].y = ignoreErr;
      }
      else
      {
        if(minErr>preErr)
        {
          minErr=preErr;
        }
      }
      LOGV("B %f: %f>%f", minMatchErr_bk[i].x, preErr, minMatchErr_bk[i].y);
      if (dbgSig) {
        float sim = 1 - SigMatchErrorNormalize(preErr, feature_signature);
        fprintf(stderr, "[SIGCAND] B[%2d] ang=%7.2f deg  err=%.6f  sim=%.6f  %s\n",
                i, minMatchErr_bk[i].x, preErr, sim,
                (minMatchErr_bk[i].y >= ignoreErr) ? "(rejected by angle_margin)" : "");
      }
    }
    if (dbgSig) fprintf(stderr, "[SIGCAND] minErr=%.6f globeMinErr_front=%.6f globeMinErr_back=%.6f → globeMinErr_ALL_pick=%.6f\n",
                        minErr, globeMinErr, globeMinErr_bk, std::min(globeMinErr, globeMinErr_bk));
    
    globeMinErr_ALL=globeMinErr;
    if(globeMinErr_ALL>globeMinErr_bk)
    {
      globeMinErr_ALL=globeMinErr_bk;
    }
    
  }
  float globeMaxSimF_ALL=1-SigMatchErrorNormalize(globeMinErr_ALL,feature_signature);
  
  
  if(sigRelativeMatchSimThres==sigRelativeMatchSimThres)//Not NaN
  {
    //check if the first avaliable error factor still not too far from the best match
    
    float sqrt_MaxSimF=1-SigMatchErrorNormalize(minErr,feature_signature);
    if(sqrt_MaxSimF/globeMaxSimF_ALL<sigRelativeMatchSimThres)
    {
      // LOGE("gErr:%f cur_Err:%f",globeMinErr_ALL,minErr);
      return -40;
    }

    for (int i = 0; i < minMatchErr.size(); i++)
    {
      
      float sqrt_SimF=1-SigMatchErrorNormalize(minMatchErr[i].y,feature_signature);
      
      // LOGE("minMatchErr[%d].y:%f sqrt_SimF:%f",i,minMatchErr[i].y,sqrt_SimF);
      if(sqrt_SimF/globeMaxSimF_ALL<sigRelativeMatchSimThres)
      {
          minMatchErr[i].y = ignoreErr;
      }
    }

    for (int i = 0; i < minMatchErr_bk.size(); i++)
    {
      float sqrt_SimF=1-SigMatchErrorNormalize(minMatchErr_bk[i].y,feature_signature);
      // LOGE("b_minMatchErr[%d].y:%f sqrt_SimF:%f",i,minMatchErr[i].y,sqrt_SimF);
      if(sqrt_SimF/globeMaxSimF_ALL<sigRelativeMatchSimThres)
      {
          minMatchErr_bk[i].y = ignoreErr;
      }
    }
  }




  LOGV("minErr:%f globeMinErr_ALL:%f mean:%f sigma:%f",
    minErr,globeMinErr_ALL,feature_signature.mean,feature_signature.sigma
  );
  
  float minAvaSimilar=(1-SigMatchErrorNormalize(minErr,feature_signature));
  LOGV("globeMaxSimF_ALL:%f sigRelativeMatchSimThres:%f minAvaSimilar:%f  sigMatchSimThres:%f ",
    globeMaxSimF_ALL,sigRelativeMatchSimThres,minAvaSimilar,sigMatchSimThres
  );
  if(minAvaSimilar<(sigMatchSimThres))//if the minimum err still not pass, then, early stop the following procesure
  {
    noteLocateMiss(minAvaSimilar, sigMatchSimThres, "signature below match threshold");
    return -30;
  }

  contourGridGrayLevelRefine(p_cropImg_cv, edge_grid, bacpac);

  // for(int i=0;i<edge_grid.contourSections.size();i++)
  // {
  //   for(int j=0;j<edge_grid.contourSections[i].size();j++)
  //   {
  //     int X=edge_grid.contourSections[i][j].pt.x;
  //     int Y=edge_grid.contourSections[i][j].pt.y;
  //     originalImage->CVector[Y][X*3]=255;
      
  //     // X=edge_grid.contourSections[i][j].pt_img.x;
  //     // Y=edge_grid.contourSections[i][j].pt_img.y;
      
  //     // originalImage->CVector[Y][X*3]=0;
  //   }
  // }
    
  {//pre-allocate
    detectedCircles.resize(featureCircleList.size());
    detectedLines.resize(featureLineList.size());
    detectedAuxPoints.resize(auxPointList.size());
    detectedSearchPoints.resize(searchPointList.size());
    detectedObjDetects.resize(objDetectList.size());
    judgeReports.resize(judgeList.size());

    //assign def
    for (int j = 0; j < objDetectList.size(); j++)
    {
      detectedObjDetects[j].def=&(objDetectList[j]);
    }
    for (int j = 0; j < featureLineList.size(); j++)
    {
      detectedLines[j].def=&(featureLineList[j]);
    }
    for (int j = 0; j < featureCircleList.size(); j++)
    {
      detectedCircles[j].def=&(featureCircleList[j]);
    }
    for (int j = 0; j < judgeList.size(); j++)
    {
      judgeReports[j].def=&(judgeList[j]);
    }
    for (int j = 0; j < auxPointList.size(); j++)
    {
      detectedAuxPoints[j].def=&(auxPointList[j]);
    }
    for (int j = 0; j < searchPointList.size(); j++)
    {
      detectedSearchPoints[j].def=&(searchPointList[j]);
    }
    RESET_REPORT(singleReport);//Set to Unset state
  }

  cm.center = acv_XY(0, 0);
  // Propagate the def-configured morph model to the ConstrainMap (mode 0 == legacy).
  cm.mode        = this->morph_mode;
  cm.reg         = this->morph_reg;
  cm.outlier_k   = this->morph_outlier_k;
  cm.min_anchors = this->morph_min_anchors;
  cm.tps_lambda  = this->morph_tps_lambda;

  float error = NAN;

  static float angle_offset = 0;
  if (0) //test angle variation
  {
    float sigma;
    // angle += angle_offset * M_PI / 180;
    if (angle_offset >  5*M_PI/180)
    {
      angle_offset =  -5*M_PI/180;
    }
    else
    {
      angle_offset += 0.5*M_PI/180;
    }
  }


  int defaultRetryCountDown = 5;
  int retryCountDown = defaultRetryCountDown; //max retry
  while (true)
  {

    if (retryCountDown == 0)
    {
      LOGI("Retry count down(%d times) reached... giveup", defaultRetryCountDown);
      //No min orientation was found
      return -1;
    }

    {
      int targetIdx = -1;
      acv_XY minErr = {NAN, NAN};
      minErr.y = ignoreErr;

      for (int i = 0; i < minMatchErr.size(); i++)
      {
        if (minErr.y > minMatchErr[i].y)
        {
          minErr = minMatchErr[i];
          isInv = false;
          targetIdx = i;
        }
      }

      for (int i = 0; i < minMatchErr_bk.size(); i++)
      {
        if (minErr.y > minMatchErr_bk[i].y)
        {
          minErr = minMatchErr_bk[i];
          isInv = true;
          targetIdx = i;
        }
      }
      if (targetIdx == -1)
      {
        LOGI("NO good angle was found!!");
        //No min orientation was found
        return -1;
      }
      if (isInv == false) //mark deletion
      {
        minMatchErr[targetIdx].y = ignoreErr;
      }
      else
      {
        minMatchErr_bk[targetIdx].y = ignoreErr;
      }

      angle = minErr.x * M_PI / 180;
      error = minErr.y;
      if (getenv("SIGCAND_DUMP")) {
        float sim = 1 - SigMatchErrorNormalize(error, feature_signature);
        fprintf(stderr, "[SIGCAND] pick attempt %d: %s ang=%.2f deg  err=%.6f  sim=%.6f\n",
                defaultRetryCountDown - retryCountDown, isInv?"BACK":"FRONT", minErr.x, error, sim);
      }
    }
    retryCountDown--;

    error = sqrt(error);
    //if(i<10)

    {
      LOGV("======%d===XY:%0.4f,%0.4f AREA:%d er:%f,inv:%d,angDeg:%f ",
           lableIdx, ldData[lableIdx].Center.x, ldData[lableIdx].Center.y, ldData[lableIdx].area, error, isInv, angle * 180 / 3.14159);
    }

    float similarFactor=(1-SigMatchErrorNormalize(error,feature_signature));
    if(similarFactor<(sigMatchSimThres))//if the minimum err still not pass, then, early stop the following procesure
    {
      LOGE("similarFactor:%f < %f", similarFactor,sigMatchSimThres);
      noteLocateMiss(similarFactor, sigMatchSimThres, "signature below match threshold");
      return -3;
    }
    singleReport.similarity=similarFactor;



    angle+=angle_offset;
    // angle=0;

    // Report rotate in the canonical (-pi, pi] range (smallest-magnitude
    // representative) so it's consistent across matchers and reads ~0 near the
    // 0/360 boundary instead of ~2*pi. The geometry below uses sin/cos and is
    // wrap-agnostic, so only the reported number is affected.
    float rot_report = angle;
    while (rot_report >   (float)M_PI) rot_report -= (float)(2 * M_PI);
    while (rot_report <= -(float)M_PI) rot_report += (float)(2 * M_PI);
    singleReport.rotate = rot_report;
    singleReport.isFlipped = isInv;

    //The angle we get from matching is current object rotates 'angle' to match target
    //But now, we want to rotate feature set to match current object, so opposite direction
    angle = -angle;
    float flip_f = 1;
    if (isInv)
    {
      flip_f = -1;
    }
    //Note, the flip_f here means to flip Y first then do rotation

    float mmpp = bacpac->sampler->mmpP_ideal(); //mm per pixel
    float ppmm = 1 / mmpp;                      //pixel per mm
    acv_XY calibCen = singleReport.Center;
    calibCen.x *= ppmm;
    calibCen.y *= ppmm;
    float cached_cos = cos(angle);
    float cached_sin = sin(angle);

    LOGV("calibCen: %f %f,angle_offset:%f", calibCen.x, calibCen.y,angle_offset);


    
    for (int j = 0; j < detectedSearchPoints.size(); j++) //reset the ConstrainMap
    {
      cm.anchorPairs[j].to = acv_XY(NAN, NAN);
    }
    // Start each frame on an un-morphed pose so iteration 1 reproduces the legacy
    // single-pass result; morph_max_iter>1 then re-locates anchors through the
    // morph built from the previous iteration until they converge.
    cm.resetTransform();
    // Relaxation/learning-rate for the re-location iteration (def "morph_alpha",
    // env MORPH_ALPHA override; <1 damps overshoot to converge on large deformations).
    morph_place_alpha = morph_alpha;
    if (const char *ma = getenv("MORPH_ALPHA")) { float a = atof(ma); if (a > 0 && a <= 1) morph_place_alpha = a; }
    std::vector<acv_XY> prev_to(cm.anchorPairs.size(), acv_XY(NAN, NAN));
    for(int k=0;k<morph_max_iter;k++)//perform locating_anchor locating and adjust
    {

      RESET_REPORT(singleReport);//Set to Unset state
      for (int j = 0; j < searchPointList.size(); j++)
      {
        // cm.anchorPairs[j].to = acv_XY(NAN, NAN);
        if (searchPointList[j].data.anglefollow.locating_anchor == false)
        {
          continue;
        }
        LOGV("ID:%d", searchPointList[j].id);

        TreeExecution(searchPointList[j].id,singleReport,eT,
          calibCen, mmpp, cached_cos, cached_sin, flip_f);//find all necessary anchor first
      }


      for (int j = 0; j < detectedSearchPoints.size(); j++) //Fill the ConstrainMap
      {
        cm.anchorPairs[j].to = acv_XY(NAN, NAN);

        bool isAnchor = false;
        if(detectedSearchPoints[j].def->data.anglefollow.locating_anchor == true)
        {
          isAnchor = true;
        }
        LOGV("ID:%d=>%d  isAnchor:%d",detectedSearchPoints[j].def->id, detectedSearchPoints[j].status, isAnchor);
        if (isAnchor == false)
        {
          continue;
        }

        // LOGI("ID:%d=>%d",detectedSearchPoints[j].def->id, detectedSearchPoints[j].status);
        if(detectedSearchPoints[j].status!= FeatureReport_sig360_circle_line_single::STATUS_SUCCESS)
        {
          continue;
        }

        acv_XY locatedPtOnTemplate = Image_mm_Domain_TO_TemplateDomain(
          detectedSearchPoints[j].pt,
          cached_sin,
          cached_cos,
          flip_f,
          calibCen,
          mmpp);
        cm.anchorPairs[j].to = locatedPtOnTemplate;
        // Morph effectiveness test: add a known regional field to the anchor
        // target so the morph sees a ground-truth deformation (diagnostics).
        if (synth_field_enabled()) {
          acv_XY d = synth_morph_field(cm.anchorPairs[j].from);
          cm.anchorPairs[j].to.x += d.x;
          cm.anchorPairs[j].to.y += d.y;
        }

        // acv_XY pos = ;
        // LOGI("XY:%f %f -> %f %f", cm.anchorPairs[j].from.x, cm.anchorPairs[j].from.y, locatedPtOnTemplate.x, locatedPtOnTemplate.y);

      }

      // Rebuild the cached morph from this iteration's anchors (no-op for mode 0).
      cm.solve();
      morph_dump(cm, searchPointList, k);
      // Converged once every valid anchor moved less than the tolerance since the
      // previous iteration. (Single-iteration default never reaches this.)
      if (k + 1 < morph_max_iter)
      {
        float maxd = 0;
        bool any_prev = false;
        for (size_t j = 0; j < cm.anchorPairs.size(); j++)
        {
          acv_XY cur = cm.anchorPairs[j].to;
          if (cur.x != cur.x) continue; // NAN
          if (prev_to[j].x == prev_to[j].x) // had a previous value
          {
            float d = acvDistance(cur, prev_to[j]);
            if (d > maxd) maxd = d;
            any_prev = true;
          }
          prev_to[j] = cur;
        }
        if (any_prev && maxd < morph_tol_mm)
          break;
      }

    }
    morph_place_alpha = 1.0f;   // final measurement uses the full converged warp

    RESET_REPORT(singleReport);//Set to Unset state, and perform official measurment with locating anchor calibration

    bool reDo_orien=false;//check if retry the orientation needed,
    for (int j = 0; j < judgeReports.size(); j++)
    {
      FeatureReport_judgeDef &def = *judgeReports[j].def;
      if (def.orientation_essential != true)
        continue;
      int status =TreeExecution(def.id,singleReport,eT,
        calibCen, mmpp, cached_cos, cached_sin, flip_f);
      if(status!=FeatureReport_sig360_circle_line_single::STATUS_SUCCESS)
      {
        reDo_orien=true;
        break;
      }
    }



    if(reDo_orien)
    {
      if (getenv("SIGCAND_DUMP")) fprintf(stderr, "[SIGCAND] REJECTED: orientation_essential judge failed → retry next candidate\n");
      LOGV(">>>>>REDO  REDO>>>>");
      LOGV(">>>>>REDO  REDO>>>>");
      LOGV(">>>>>REDO  REDO>>>>");
      LOGV(">>>>>REDO  REDO>>>>");
      LOGV(">>>>>REDO  REDO>>>>");
      continue;
    }
    //if the orientation is correct, do the rest of judge 


    bool ignore_unnecessary_shape=false;
    bool ignore_unnecessary_inspection=false;
    if(ignore_unnecessary_shape==false)
    {
      int status =TreeExecution(singleReport,eT,
        calibCen, mmpp, cached_cos, cached_sin, flip_f);
    }
    else
    {
      for (int j = 0; j < judgeReports.size(); j++)
      {
        FeatureReport_judgeDef &def = *judgeReports[j].def;
        if(ignore_unnecessary_inspection==true && def.quality_essential==false)
        {//not unnecessary
          continue;
        }
        int status =TreeExecution(def.id,singleReport,eT,
          calibCen, mmpp, cached_cos, cached_sin, flip_f);
      }
    }

    SET_UNSET_REPORT_NA(singleReport);

    break;
  }



  // for(int i=0;;i++)
  // {
  //   const ContourFetch::ptInfo* pinfo= edge_grid.get(i);
  //   if(pinfo==NULL)break;
  //   int X =(int)pinfo->pt.x;
  //   int Y =(int)pinfo->pt.y;
  //   originalImage->CVector[Y][3*X]=255;
  // }
  // acv_XY ttt = acvRotation(cached_sin, cached_cos, flip_f, acv_XY(100, 0));

  // acvDrawLine(originalImage,
  //             calibCen.x,
  //             calibCen.y,
  //             calibCen.x + ttt.x,
  //             calibCen.y + ttt.y,
  //             20, 255, 128);
  // acvCloneImage(originalImage,originalImage,1);
  return 0;
}

// Grayscale gradient-edge signature (matching_method="edge_sig"). Mirrors
// convertContourGrid2Signature's units/binning, but sources the per-angle edge
// from the GRAYSCALE image (ray-cast from the centroid, outermost strong |grad|
// edge) instead of the binary silhouette -> exposure/tint robust.
//   center_lb : centroid in labeled-buffer coords
//   ideal_center : same point in ideal coords (as the binary path uses)
//   grayOrig : full-res grayscale image (sampled at coord*dsampLevel)
static float graySampleBilinear(const cv::Mat &im, float x, float y)
{
  const int W = im.cols, H = im.rows;
  // Written so NaN FAILS: all four of the old comparisons are false for a NaN
  // coordinate, so it fell through to (int)NaN (UB) and a wild row pointer.
  if (!(x >= 0 && y >= 0 && x < W - 1 && y < H - 1)) return -1;
  int x0 = (int)x, y0 = (int)y; float fx = x - x0, fy = y - y0;
  const int cn = im.channels();   // 1 (native gray) or 3 (B=G=R, sample ch0)
  const unsigned char *r0 = im.ptr<unsigned char>(y0);
  const unsigned char *r1 = im.ptr<unsigned char>(y0 + 1);
  float a = r0[x0*cn], b = r0[(x0+1)*cn], c = r1[x0*cn], d = r1[(x0+1)*cn];
  return (a*(1-fx)+b*fx)*(1-fy) + (c*(1-fx)+d*fx)*fy;
}
bool convertGrayEdges2Signature(acv_XY center_lb, acv_XY ideal_center, const cv::Mat &grayOrig,
                                float dsampLevel, float searchRadius_lb,
                                std::vector<acv_XY> &o_signature, FeatureManager_BacPac *bacpac,
                                float minStrength, float step = 1.5f)
{
  int N = (int)o_signature.size();
  if (N == 0 || grayOrig.empty()) return false;
  const float rInner = 2.0f;
  if (step <= 0) step = 1.5f;
  std::vector<char> found(N, 0);
  for (int b = 0; b < N; b++) { o_signature[b].x = 0; o_signature[b].y = 0; }

  for (int b = 0; b < N; b++)
  {
    float th = 2.0f * M_PI * b / N;
    float dx = cosf(th), dy = sinf(th);
    float bestR = 0, bestStr = 0; float gP2 = 0, gP = 0, rP = 0; bool h1 = false, h2 = false;
    for (float r = rInner; r <= searchRadius_lb; r += step)
    {
      float iIn  = graySampleBilinear(grayOrig, (center_lb.x + dx*(r-step))*dsampLevel, (center_lb.y + dy*(r-step))*dsampLevel);
      float iOut = graySampleBilinear(grayOrig, (center_lb.x + dx*(r+step))*dsampLevel, (center_lb.y + dy*(r+step))*dsampLevel);
      if (iIn < 0 || iOut < 0) { h1 = h2 = false; continue; }
      float g = fabsf(iOut - iIn);
      if (h2 && gP >= gP2 && gP >= g && gP >= minStrength) { bestR = rP; bestStr = gP; } // outermost peak
      gP2 = gP; gP = g; rP = r; h2 = h1; h1 = true;
    }
    if (bestStr > 0)
    {
      acv_XY E = { center_lb.x + dx*bestR, center_lb.y + dy*bestR };
      bacpac->sampler->img2ideal(&E); // same transform as the contour path
      float diffX = E.x - ideal_center.x, diffY = E.y - ideal_center.y;
      float theta = acvFAtan2(diffY, diffX);
      int idx = round(N * theta / (2 * M_PI)); if (idx < 0) idx += N; if (idx >= N) idx -= N;
      float R = hypot(diffX, diffY);
      if (o_signature[idx].x < R) { o_signature[idx].x = R; o_signature[idx].y = theta; found[idx] = 1; }
    }
  }
  // gap-fill empty bins (no zeros -> the existing correlation matcher stays valid)
  for (int b = 0; b < N; b++)
  {
    if (found[b]) continue;
    int lft = -1, rgt = -1;
    for (int d = 1; d <= N; d++) { int j = ((b-d)%N+N)%N; if (found[j]) { lft = j; break; } }
    for (int d = 1; d <= N; d++) { int j = (b+d)%N;       if (found[j]) { rgt = j; break; } }
    if (lft >= 0 && rgt >= 0) o_signature[b].x = 0.5f * (o_signature[lft].x + o_signature[rgt].x);
    else if (lft >= 0)        o_signature[b].x = o_signature[lft].x;
    else if (rgt >= 0)        o_signature[b].x = o_signature[rgt].x;
    o_signature[b].y = 2.0f * M_PI * b / N;
  }
  return true;
}

// v2 helper: extract the ordered cartesian boundary points (ideal coord) the
// signature builder would have consumed. Used so ContourSignature can be
// re-sampled from a shifted centroid without re-walking the grid.
bool extractContourGridCartesian(ContourFetch contour, std::vector<acv_XY> &o_cartesian_ideal, FeatureManager_BacPac *bacpac)
{
  o_cartesian_ideal.clear();
  if (contour.contourSections.size() == 0) return false;
  for (ContourFetch::ptInfo ptinfo : contour.contourSections[0])
  {
    acv_XY copos = ptinfo.pt;
    bacpac->sampler->img2ideal(&copos);
    if (copos.x != copos.x || copos.y != copos.y) continue;
    o_cartesian_ideal.push_back(copos);
  }
  return !o_cartesian_ideal.empty();
}

bool convertContourGrid2Signature(acv_XY center, ContourFetch contour, std::vector<acv_XY> &o_signature, FeatureManager_BacPac *bacpac)
{
  if (contour.contourSections.size() == 0)
    return false;
  // A zero-length signature indexes o_signature[0] on an empty vector: the bin
  // index is round(size * theta / 2pi), which is 0 when size is 0, and every
  // guard below is a comparison against NaN (always false) so nothing stops
  // it. Reachable from a def whose signature.magnitude/angle arrays are empty
  // -- ContourSignature::RELOAD accepts that as long as the two are the same
  // length, which two empty arrays are.
  if (o_signature.empty())
    return false;

  int preIdx = -1;
  int _1stIdx = -1;
  for (ContourFetch::ptInfo ptinfo : contour.contourSections[0])
  {
    acv_XY copos = ptinfo.pt;

    bacpac->sampler->img2ideal(&copos);
    float diffY = copos.y - center.y;
    float diffX = copos.x - center.x;
    if (diffX != diffX || diffY != diffY)
    {
      continue;
    }
    if (diffY<0.1 && diffY>-0.1)//prevent error/sensitive condition
    {
      continue;
    }
    float theta = acvFAtan2(diffY, diffX); //-pi ~pi
    //if(theta<0)theta+=2*M_PI;
    int idx = round(o_signature.size() * theta / (2 * M_PI));
    if (idx < 0)
      idx += o_signature.size();
    //if(idx>=signature.size())idx-=signature.size();
    if (preIdx == -1)
    {
      _1stIdx = idx;
      preIdx = idx;
    }
    float R = hypot(diffX, diffY);
    if (o_signature[idx].x < R)
    {
      o_signature[idx].x = R;
      o_signature[idx].y = theta;
      interpolateSignData(o_signature, preIdx, idx);
    }
    preIdx = idx;
  }

  return true;
}

FeatureManager_sig360_circle_line::~FeatureManager_sig360_circle_line()
{

  for (int i = 0; i < reportDataPool.size(); i++)
  {
    delete reportDataPool[i].detectedCircles;
    delete reportDataPool[i].detectedLines;
    delete reportDataPool[i].detectedAuxPoints;
    delete reportDataPool[i].detectedSearchPoints;
    delete reportDataPool[i].detectedObjDetects;
    delete reportDataPool[i].judgeReports;
  }
  reportDataPool.resize(0);
  reports.resize(0);
}

int FeatureManager_sig360_circle_line::FeatureMatching(cv::Mat &img_cv)
{
  // No-candidate frame (station clean area dirty): locate nothing.
  //
  // Placed above the engine branch on purpose -- it must hold for BOTH
  // localization schemes.  The shape path would otherwise still run line2Dup
  // over the whole region (it works off originalImage_cv and never looks at
  // the group's ldData, so an empty candidate list does not stop it), and the
  // legacy path would still walk signatures.  One guard, both engines.
  //
  // What is produced is a genuine zero-object report, not a cleared one:
  // `reports` empty, error NONE, region_dropped 0, report.type and bacpac
  // untouched.  GetReport() then returns the same shape a frame with nothing
  // in it returns, so the part is still counted by the UI as an empty report.
  if (no_candidate_frame)
  {
    report.bacpac = bacpac;
    reports.resize(0);
    report.data.sig360_circle_line.reports = &reports;
    report.data.sig360_circle_line.error = FeatureReport_ERROR::NONE;
    report.data.sig360_circle_line.region_dropped = 0;
    {
      auto &L = report.data.sig360_circle_line.locate;
      L.best = NAN; L.thres = NAN; L.candidates = 0;
      snprintf(L.code, sizeof(L.code), "no_region");
      snprintf(L.reason, sizeof(L.reason), "no candidate region in the frame");
    }
    return 0;
  }

  // Shape-based localizer path: bypass binarize/CCL/signature entirely and
  // locate via line2Dup + ROI refine on the original grayscale. Falls through
  // to the legacy sig360 path when shape training wasn't available.
  if (locating_engine == 1 && !shape_ready && shape_untrained_reason[0])
  {
    auto &L = report.data.sig360_circle_line.locate;
    L.best = NAN; L.thres = NAN; L.candidates = 0;
    snprintf(L.code, sizeof(L.code), "%s", shape_untrained_code);
    snprintf(L.reason, sizeof(L.reason), "%s", shape_untrained_reason);
  }
  // Recorded HERE, at the one gate that decides it, so the report cannot claim
  // an engine the run did not use. A def asking for shape_based whose training
  // failed reaches the sig360 path below and is reported as sig360, which is
  // what happened.
  report.data.sig360_circle_line.locator_used = (locating_engine == 1 && shape_ready) ? 1 : 0;
  if (locating_engine == 1 && shape_ready)
  {
    return FeatureMatching_shape();
  }
  if (img_cv.empty()) return -1;
  if (!img_cv.isContinuous()) img_cv = img_cv.clone();
  // img_cv is the LABELED image (binary_processing_group's binary_img_storage
  // after acvComponentLabeling_cv). originalImage was independently set via
  // setOriginalImage(cv::Mat&) to the SOURCE image and is used by the body's
  // grayscale samplers (caliper / search_point_cv / edgeTracking).
  report.bacpac = bacpac;
  float ppmm = 1 / bacpac->sampler->mmpP_ideal();
  ; //pixel per mm

  vector<acv_LabeledData> &ldData = *this->_ldData;
  int grid_size = 50;
  bool drawDBG_IMG = false;
  cv::Mat &labeledBuff_cv = img_cv;
  //acvImage *smoothedImg = &buff2;
  //acvCloneImage( img,buff_, -1);
  //acvCloneImage(img, labeledBuff, -1);
  //acvCloneImage(originalImage, smoothedImg, -1);
  //acvBoxFilter(buff_,smoothedImg,7);
  //acvBoxFilter(buff_,smoothedImg,7);
  //acvBoxFilter(buff_,smoothedImg,7);
  //acvBoxFilter(buff_,smoothedImg,2);
  //acvBoxFilter(buff_,smoothedImg,2);

  tmp_signature.RESET(feature_signature.signature_data.size());

  reports.resize(0);

  // Phase 2: when matching_version=2 AND group exposed the CV_8UC1 binary,
  // build all per-label signatures + cartesian boundaries in a single pass
  // up-front (morph boundary + dual-sig diffusion), then later look them up
  // by label index instead of calling the legacy walker per label.
  std::vector<std::vector<acv_XY>> phase2_perLabelSig;
  std::vector<std::vector<acv_XY>> phase2_perLabelCart;
  bool phase2_active = (this->matching_version == 2)
                       && (matching_method == 0)   // contour_sig only for now
                       && bacpac && bacpac->binary_uc1_for_phase2
                       && !bacpac->binary_uc1_for_phase2->empty();
  if (phase2_active)
  {
    std::vector<acv_LabeledData> phase2_ld_unused;  // group's ldData is the truth
    buildLabeledSignatures_phase2(*bacpac->binary_uc1_for_phase2,
                                  phase2_ld_unused,
                                  phase2_perLabelSig,
                                  phase2_perLabelCart,
                                  (int)feature_signature.signature_data.size(),
                                  /*K_min=*/2,
                                  /*connectivity=*/8);
  }

  // ---- inspection region: decide WHICH labels are even candidates ----------
  //
  // This runs BEFORE single_result_area_ratio on purpose. Put it any later and
  // the largest-blob heuristic below wins: if the biggest label in the frame is
  // outside the station, onlyIdx points at it, every other label is skipped,
  // and the object that IS at the station never gets a report for a later
  // filter to keep. The region has to be the primary selector, not a
  // post-hoc filter over whatever the heuristics already chose.
  //
  // A separate vector rather than ldData[i].misc because the areaThres loop
  // further down assigns misc unconditionally and would erase it.
  //
  // Nothing is cropped. ldData centres stay in inspection-image pixels at
  // dsampLevel; only the comparison lifts them to full-sensor pixels. That is
  // the whole point of doing it here instead of cropping the frame -- every
  // imgOffset/cropOffset assumption in the measurement code stays exactly as
  // it was.
  std::vector<char> in_region(ldData.size(), 1);
  int region_dropped = 0;
  if (bacpac && bacpac->hasInspRegion())
  {
    acv_XY sOff = bacpac->sampler ? bacpac->sampler->getOriginOffset() : acv_XY{0.f, 0.f};
    for (size_t i = 2; i < ldData.size(); i++)
    {
      float fx = ldData[i].Center.x * dsampLevel + sOff.x;
      float fy = ldData[i].Center.y * dsampLevel + sOff.y;
      // The label carries a real bounding box, so the containment test has
      // something honest to work with -- no radius guessed from an area.
      float lx = ldData[i].LTBound.x * dsampLevel + sOff.x;
      float ly = ldData[i].LTBound.y * dsampLevel + sOff.y;
      float rx = ldData[i].RBBound.x * dsampLevel + sOff.x;
      float ry = ldData[i].RBBound.y * dsampLevel + sOff.y;
      if (!bacpac->objInInspRegion(fx, fy, lx, ly, rx, ry))
      { in_region[i] = 0; region_dropped++; report.data.sig360_circle_line.region_dropped++; }
    }
    if (region_dropped)
      LOGI("insp_region [%.0f,%.0f %.0fx%.0f] fit=%s: dropped %d of %d labels outside the station",
           bacpac->insp_region_x, bacpac->insp_region_y,
           bacpac->insp_region_w, bacpac->insp_region_h,
           bacpac->insp_region_fit == FeatureManager_BacPac::INSP_FIT_CONTAIN ? "contain" : "centre",
           region_dropped, (int)ldData.size() - 2);

    // Where the real objects actually landed, in the SAME space the test above
    // uses. Without this the region is a black box: "1899 of 1901 dropped" does
    // not say whether the part was 10px outside the box or the box is in the
    // wrong coordinate space entirely.
    //
    // Both numbers are printed on purpose. `raw` is what the filter compares --
    // full-sensor px straight off the labeling. `ideal` is the same point after
    // sampler->img2ideal(), which is the space the REPORT's cx/cy live in and
    // therefore the space the WebUI overlay draws the box in. If those two
    // disagree by more than a pixel or two, the box on screen is not the box the
    // core is testing against, and that is the bug -- not the filter.
    //
    // Only the biggest few labels; the rest are backlight speckle (1900 of them)
    // and printing those would bury the answer.
    {
      std::vector<int> big;
      for (size_t i = 2; i < ldData.size(); i++)
        if (ldData[i].area > 200) big.push_back((int)i);
      std::sort(big.begin(), big.end(),
                [&](int a, int b){ return ldData[a].area > ldData[b].area; });
      if (big.size() > 6) big.resize(6);
      for (size_t k = 0; k < big.size(); k++)
      {
        int i = big[k];
        float rx = ldData[i].Center.x * dsampLevel + sOff.x;
        float ry = ldData[i].Center.y * dsampLevel + sOff.y;
        acv_XY ideal = acv_XY(ldData[i].Center.x * dsampLevel, ldData[i].Center.y * dsampLevel);
        if (bacpac->sampler) bacpac->sampler->img2ideal(&ideal);
        LOGI("insp_region:   label %d area %d  raw(%.0f,%.0f) ideal(%.0f,%.0f) "
             "bbox[%.0f,%.0f %.0fx%.0f] -> %s",
             i, ldData[i].area, rx, ry, ideal.x + sOff.x, ideal.y + sOff.y,
             ldData[i].LTBound.x * dsampLevel + sOff.x,
             ldData[i].LTBound.y * dsampLevel + sOff.y,
             (ldData[i].RBBound.x - ldData[i].LTBound.x) * dsampLevel,
             (ldData[i].RBBound.y - ldData[i].LTBound.y) * dsampLevel,
             in_region[i] ? "KEEP" : "drop");
      }
    }
  }

  int onlyIdx = -1;
  if (single_result_area_ratio > 0 && ldData.size() >= 3)
  {
    onlyIdx = 0;
    int totalArea = ldData[1].area;

    LOGV("AREA 0:%d    1:%d", ldData[0].area, ldData[1].area);
    int maxArea = 0;
    for (int i = 2; i < ldData.size(); i++)
    {
      if (!in_region[i]) continue;   // outside the station: not a candidate, and
                                     // not part of the total either -- a blob at
                                     // the far side of the plate must not shrink
                                     // this ratio and reject a clean station.
      LOGV("AREA[%d]:%d", i, ldData[i].area);
      totalArea += ldData[i].area;
      if (maxArea < ldData[i].area)
      {
        onlyIdx = i;
        maxArea = ldData[i].area;
      }
    }

    float ratio = (float)maxArea / totalArea;

    LOGI("RATIO:maxArea:%d totalArea:%d  ratio:%f", maxArea, totalArea, ratio);
    if (ratio < single_result_area_ratio || onlyIdx == -1)
    {

      return -1;
    }
  }
  
  int avaliable_ld_size = 0;
  int areaThres = 0;
  if(0)
  {
    for (int i = 2; i < ldData.size(); i++)
    {
      //LOGI("ldData[%d].area=%d",i,ldData[i].area);
      if (areaThres < ldData[i].area)
      {
        areaThres = ldData[i].area;
      }
    }
    areaThres=areaThres*7/10;
  }
  else
  {
    areaThres= 100*dsampLevel*dsampLevel; //HACK:100 no particular reason, just a hack filter
  }

  for (int i = 2; i < ldData.size(); i++)
  {
    if (ldData[i].area < areaThres )
    {
      // ldData[i].area=0;
      ldData[i].misc = -1; //mark ignore
    }
    else
    {
      ldData[i].misc = 1;
      avaliable_ld_size++;
    }
  }

  int scanline_skip = 15;

  float sigma;

  {
    if (reportDataPool.size() < avaliable_ld_size) //only expand
    {
      int oriSize = reportDataPool.size();
      reportDataPool.resize(avaliable_ld_size);

      for (int i = oriSize; i < reportDataPool.size(); i++)
      {
        reportDataPool[i].detectedCircles = new vector<FeatureReport_circleReport>(0);
        reportDataPool[i].detectedLines = new vector<FeatureReport_lineReport>(0);
        reportDataPool[i].detectedAuxPoints = new vector<FeatureReport_auxPointReport>(0);
        reportDataPool[i].detectedSearchPoints = new vector<FeatureReport_searchPointReport>(0);
        reportDataPool[i].detectedObjDetects = new vector<FeatureReport_objDetectReport>(0);
        reportDataPool[i].judgeReports = new vector<FeatureReport_judgeReport>(0);
      }
    }
  }

  LOGV("ldData.size()=%d onlyIdx:%d", ldData.size(),onlyIdx);
  for (int i = 2; i < ldData.size(); i++)
  {                           // idx 0 is not a label, idx 1 is for outer frame and connected objects(with the outter frame)
    if (ldData[i].misc == -1) //the ignore mark
      continue;
    if (!in_region[i])        //outside the inspection region (the station)
      continue;
    if (onlyIdx > 0 && i != onlyIdx)
    {
      continue;
    }

    LOGV("ldData[%d].area=%d",i,ldData[i].area);
    p_cropImg_cv = labeledBuff_cv;
    cropOffset.x=0;
    cropOffset.y=0;
    acv_LabeledData curLableDat=(acv_LabeledData){
      .LTBound=acvVecSub(ldData[i].LTBound,cropOffset),
      .RBBound=acvVecSub(ldData[i].RBBound,cropOffset),
      .Center=acvVecSub(ldData[i].Center,cropOffset),
      .area= ldData[i].area,
    };
    edge_grid.RESET();
    cv::Mat _crop_cv = p_cropImg_cv;
    int contGridRet=extractLabeledContourDataToContourGrid(_crop_cv, i, curLableDat, edge_grid, scanline_skip);
    // edge_grid.ptMult(dsampLevel/2);
    if(contGridRet!=0)
    {
      LOGI("contGridRet:%d",contGridRet);
      continue;
    }

    p_cropImg_cv = originalImage_cv;


    
    if (0)
    {
      static float rot = 0;
      rot += 10 * 3.14 / 180;
      float mag = 3;
      ldData[i].Center = acvVecAdd(ldData[i].Center, acv_XY(mag * sin(rot), mag * cos(rot)));
    }

    acv_XY ideal_center = acvVecMult(curLableDat.Center,dsampLevel);

    bacpac->sampler->img2ideal(&ideal_center);

    ideal_center = acvVecMult(ideal_center,1.0/dsampLevel);
    LOGV(">>>>>%f  %f",ideal_center.x,ideal_center.y);
    if (matching_method == 1) // edge_sig: grayscale gradient edge per ray (lighting robust)
    {
      float ex = fmax(fabs(curLableDat.RBBound.x-curLableDat.Center.x), fabs(curLableDat.Center.x-curLableDat.LTBound.x));
      float ey = fmax(fabs(curLableDat.RBBound.y-curLableDat.Center.y), fabs(curLableDat.Center.y-curLableDat.LTBound.y));
      float searchRadius_lb = hypot(ex, ey) * 1.25f + 10;
      convertGrayEdges2Signature(curLableDat.Center, ideal_center, originalImage_cv, dsampLevel,
                                 searchRadius_lb, tmp_signature.signature_data, bacpac, edge_sig_min_strength,
                                 edge_sig_ray_step);
    }
    else if (phase2_active && i >= 0 && i < (int)phase2_perLabelSig.size()
             && !phase2_perLabelSig[i].empty())
    {
      // Phase 2: copy the pre-built dual-sig signature for this label. Units
      // are still input-px (group's binary_img_storage pixel space); the
      // *=dsampLevel/ppmm scaling below converts to mm exactly as the legacy
      // convertContourGrid2Signature output would have.
      tmp_signature.signature_data = phase2_perLabelSig[i];
    }
    else // contour_sig: binary silhouette contour (default, backward compatible)
    {
      convertContourGrid2Signature(ideal_center, edge_grid, tmp_signature.signature_data, bacpac);
    }

    //the tmp_signature is in Pixel unit, convert it to mm
    for (int j = 0; j < tmp_signature.signature_data.size(); j++)
    {
      tmp_signature.signature_data[j].x *=dsampLevel/ ppmm;

      // LOGI("%d=>%f",j,tmp_signature.signature_data[j].x);
    }

    // v2 path: also store the cartesian boundary (mm, ideal-coord) and the
    // sample center, so xrefine_v2_centroidIter can re-sample after each
    // centroid LSQ step. Skipped for v1 to keep its hot path untouched.
    tmp_signature.cartesian_ideal.clear();
    tmp_signature.sample_center = acv_XY(0, 0);
    if (this->matching_version == 2 && matching_method == 0)
    {
      const float k = dsampLevel / ppmm;
      // Phase 2 path: cartesian comes directly from buildLabeledSignatures_phase2
      // (input-px units, no img2ideal applied since group's binary_img_storage
      // already lives in the ideal-coord-equivalent grid).
      // Legacy path: walk edge_grid -> px -> mm via extractContourGridCartesian.
      std::vector<acv_XY> cart_pix;
      bool have_cart = false;
      if (phase2_active && i >= 0 && i < (int)phase2_perLabelCart.size()
          && !phase2_perLabelCart[i].empty())
      {
        cart_pix = phase2_perLabelCart[i];
        have_cart = true;
      }
      else if (extractContourGridCartesian(edge_grid, cart_pix, bacpac))
      {
        have_cart = true;
      }
      if (have_cart)
      {
        tmp_signature.cartesian_ideal.reserve(cart_pix.size());
        for (acv_XY &p : cart_pix)
          tmp_signature.cartesian_ideal.push_back(acv_XY(p.x * k, p.y * k));
        tmp_signature.sample_center = acv_XY(ideal_center.x * k, ideal_center.y * k);
        // Legacy guard was |diffY| < 0.1 dsamp-px. Scale into mm to keep the
        // same behavior on the resampled signature.
        tmp_signature.dy_skip_thres = 0.1f * k;
      }
    }

    // acvSaveBitmapFile("FFKFKJDK3.BMP", labeledBuff);
    // exit(-1);
    tmp_signature.CalcInfo();

    // ---- DEBUG: v1-vs-v2 signature + angle comparison (headless --insp) ------
    // Set INSP_CMP_V1V2=1 to, per label, build BOTH the legacy v1 contour
    // signature (from the same edge_grid) and the v2 morph-boundary dual-sig
    // (already in tmp_signature), then run BOTH refiners against the SAME
    // feature_signature and log:
    //   (a) whether the two signature CONTOURS agree (per-bin radius diff), and
    //   (b) whether both matchers land on a similar best ANGLE.
    // Requires a v2 def (so the phase2 sig exists); the v1 sig is rebuilt here.
    // Optional INSP_CMP_V1V2_DUMP=<file.csv> appends both signatures (for plot).
    if (getenv("INSP_CMP_V1V2") && phase2_active)
    {
      const float k_mm = dsampLevel / ppmm;
      const int N = (int)feature_signature.signature_data.size();

      // v2 signature == the one just built into tmp_signature (mm units).
      ContourSignature sig_v2 = tmp_signature;

      // Rebuild the v1 legacy contour signature from the same edge_grid.
      ContourSignature sig_v1; sig_v1.RESET(N);
      convertContourGrid2Signature(ideal_center, edge_grid, sig_v1.signature_data, bacpac);
      for (acv_XY &p : sig_v1.signature_data) p.x *= k_mm;   // px -> mm (main-path scale)
      sig_v1.CalcInfo();

      // (a) contour agreement: per-bin radius diff (.x holds radius in mm).
      int nBin = (int)sig_v1.signature_data.size();
      if ((int)sig_v2.signature_data.size() < nBin) nBin = (int)sig_v2.signature_data.size();
      double sumAbs = 0, maxAbs = 0; int nCmp = 0;
      for (int b = 0; b < nBin; b++) {
        float r1 = sig_v1.signature_data[b].x, r2 = sig_v2.signature_data[b].x;
        if (!(r1 > 0) || !(r2 > 0)) continue;               // skip empty bins
        double d = fabs(r1 - r2); sumAbs += d; if (d > maxAbs) maxAbs = d; nCmp++;
      }
      double meanAbs = nCmp ? sumAbs / nCmp : NAN;

      // (b) run both refiners against the SAME feature_signature (front facing).
      // Copy the sources: xrefine_v2_centroidIter mutates src (resamples).
      std::vector<acv_XY> e_v1, e_v2;
      ContourSignature s1 = sig_v1, s2 = sig_v2;
      xrefine(feature_signature, s1, 36 / 3, e_v1, false, 10, 5, 0.5);
      acv_XY c2 = s2.sample_center;
      xrefine_v2_centroidIter(feature_signature, s2, 36 / 3, e_v2, false, 10, 5, 0.5,
                              c2, this->matching_v2_max_iter, this->matching_v2_tol_mm, NULL);
      float a1 = NAN, er1 = INFINITY, a2 = NAN, er2 = INFINITY;
      for (acv_XY &e : e_v1) if (e.y < er1) { er1 = e.y; a1 = e.x; }
      for (acv_XY &e : e_v2) if (e.y < er2) { er2 = e.y; a2 = e.x; }
      float dAng = a1 - a2;
      while (dAng > 180) dAng -= 360; while (dAng < -180) dAng += 360;

      // (c) FFT circular normalized cross-correlation (global peak, sub-bin) on
      // the same v1 and v2 signatures vs the template -- no sweep, no iteration.
      float aF1 = NAN, aF2 = NAN;
      float scF1 = matchAngleFFT(feature_signature.signature_data, sig_v1.signature_data, false, aF1);
      float scF2 = matchAngleFFT(feature_signature.signature_data, sig_v2.signature_data, false, aF2);
      float dFv1 = aF2 - a1; while (dFv1 > 180) dFv1 -= 360; while (dFv1 < -180) dFv1 += 360;

      LOGI("[CMP] label %d c(%.0f,%.0f) bins=%d mean|dR|=%.4f max|dR|=%.4f | "
           "v1=%.3f(e%.4f)  v2=%.3f(e%.4f) dAng=%.2f | "
           "fft_v1=%.3f(ncc%.4f) fft_v2=%.3f(ncc%.4f)  fftv2-v1=%.2f",
           i, ldData[i].Center.x, ldData[i].Center.y, nCmp, meanAbs, maxAbs,
           a1, er1, a2, er2, dAng,
           aF1, scF1, aF2, scF2, dFv1);

      // (d) speed: per-call cost of each angle finder (INSP_TIME_MATCH=<reps>).
      if (const char *tm = getenv("INSP_TIME_MATCH"))
      {
        int R = atoi(tm); if (R < 1) R = 500;
        using clk = std::chrono::high_resolution_clock;
        volatile float sink = 0;   // defeat dead-code elimination
        // v1: plain brute-force xrefine (no mutation of src).
        auto t0 = clk::now();
        for (int r = 0; r < R; r++) { std::vector<acv_XY> e; ContourSignature s = sig_v1; xrefine(feature_signature, s, 36/3, e, false, 10,5,0.5); sink += e.empty()?0:e[0].x; }
        auto t1 = clk::now();
        // v2: centroid-iter (fresh copy each rep; it resamples src in place).
        for (int r = 0; r < R; r++) { std::vector<acv_XY> e; ContourSignature s = sig_v2; acv_XY c = s.sample_center; xrefine_v2_centroidIter(feature_signature, s, 36/3, e, false, 10,5,0.5, c, this->matching_v2_max_iter, this->matching_v2_tol_mm, NULL); sink += e.empty()?0:e[0].x; }
        auto t2 = clk::now();
        // fft: single global correlation.
        for (int r = 0; r < R; r++) { float a; sink += matchAngleFFT(feature_signature.signature_data, sig_v2.signature_data, false, a); }
        auto t3 = clk::now();
        // bare copy cost (subtract to isolate algo).
        for (int r = 0; r < R; r++) { ContourSignature s = sig_v2; sink += s.signature_data.empty()?0:s.signature_data[0].x; }
        auto t4 = clk::now();
        auto us = [&](clk::time_point a, clk::time_point b){ return std::chrono::duration_cast<std::chrono::nanoseconds>(b-a).count()/1000.0/R; };
        LOGI("[TIME] label %d reps=%d  v1=%.2fus  v2=%.2fus  fft=%.2fus  (copy=%.2fus)  -> v1-copy=%.2f v2-copy=%.2f fft-copy=%.2f us  [sink=%.1f]",
             i, R, us(t0,t1), us(t1,t2), us(t2,t3), us(t3,t4),
             us(t0,t1)-us(t3,t4), us(t1,t2)-us(t3,t4), us(t2,t3)-us(t3,t4), (float)sink);
      }

      if (const char *dp = getenv("INSP_CMP_V1V2_DUMP")) {
        FILE *fp = fopen(dp, "a");
        if (fp) {
          fprintf(fp, "# label,%d,center,%.2f,%.2f,v1ang,%.3f,v2ang,%.3f\n",
                  i, ldData[i].Center.x, ldData[i].Center.y, a1, a2);
          for (int b = 0; b < nBin; b++)
            fprintf(fp, "%d,%d,%.5f,%.5f\n", i, b,
                    sig_v1.signature_data[b].x, sig_v2.signature_data[b].x);
          fclose(fp);
        }
      }
    }
    // ---- END DEBUG ---------------------------------------------------------

    { //early intercept just to check mean and sigma

      LOGV("mCur:%f  mFea:%f",tmp_signature.mean, feature_signature.mean);
      
      float meanRatio = tmp_signature.mean / feature_signature.mean;
      if (meanRatio > 1)
        meanRatio = 1 / meanRatio;
      float sigmaRatio = tmp_signature.sigma / feature_signature.sigma;
      if (sigmaRatio > 1)
        sigmaRatio = 1 / sigmaRatio;

      float stage1Sim = meanRatio * sigmaRatio;
      LOGV("mR:%f  sR:%f stage1Sim:%f", meanRatio, sigmaRatio, stage1Sim);
      if (meanRatio < 0.5 || stage1Sim < sig_st1_matching_sim_thres)
        continue;
    }

    sign360_process(tmp_signature.signature_data, signature_data_buffer);

    // LOGI(">>feature_signature");
    // for(int i=0;i<feature_signature.size();i++)
    // {
    //   acv_XY xy=feature_signature[i];

    //   printf("%4.1f ",hypot(xy. X,xy.y));
    // }
    // LOGI(">>=================");
    // for(int i=0;i<tmp_signature.size();i++)
    // {
    //   acv_XY xy=tmp_signature[i];

    //   printf("%4.1f ",hypot(xy.x,xy.y));
    // }
    // LOGI(">>=================");

    float mmpp = bacpac->sampler->mmpP_ideal(); //mm per pixel
    FeatureReport_sig360_circle_line_single singleReport =
        {
            .detectedCircles = reportDataPool[reports.size()].detectedCircles,
            .detectedLines = reportDataPool[reports.size()].detectedLines,
            .detectedAuxPoints = reportDataPool[reports.size()].detectedAuxPoints,
            .detectedSearchPoints = reportDataPool[reports.size()].detectedSearchPoints,
            .detectedObjDetects = reportDataPool[reports.size()].detectedObjDetects,
            .judgeReports = reportDataPool[reports.size()].judgeReports,
            .LTBound = acvVecMult(curLableDat.LTBound,dsampLevel),
            .RBBound = acvVecMult(curLableDat.RBBound,dsampLevel),
            .Center = acvVecMult(curLableDat.Center,dsampLevel),
            .area = (float)curLableDat.area*dsampLevel*dsampLevel,
            .pix_area = curLableDat.area*dsampLevel*dsampLevel,
            .labeling_idx = i,
            // .rotate = angle,
            // .isFlipped = isInv,
            .scale = 1,
            .targetName = NULL};
    //singleReport.Center=acvVecRadialDistortionRemove(singleReport.Center,param);

    bacpac->sampler->img2ideal(&singleReport.Center);
    singleReport.Center = acvVecMult(singleReport.Center, mmpp);
    bacpac->sampler->img2ideal(&singleReport.LTBound);
    singleReport.LTBound = acvVecMult(singleReport.LTBound, mmpp);
    bacpac->sampler->img2ideal(&singleReport.RBBound);
    singleReport.RBBound = acvVecMult(singleReport.RBBound, mmpp);
    singleReport.area *= mmpp * mmpp;
    edge_grid.ptMult(dsampLevel);
    
    edge_grid.ptSubdivision(dsampLevel);
    //LOGV("======%d===er:%f,inv:%d,angDeg:%f",i,error,isInv,angle*180/3.14159);

    int ret = SingleMatching(i, &(ldData[0]),
                             grid_size, edge_grid, scanline_skip, bacpac,
                             singleReport,
                             tmp_points, m_sections);
    if (ret == 0)
    {
      reports.push_back(singleReport);
    }
  }

  { //convert pixel unit to mm
    float mmpp = bacpac->sampler->mmpP_ideal();
  }

  //LOGI(">>>>>>>>");
  return 0;
}

// ===========================================================================
// Shape-based localizer (line2Dup + ROI refine) -- opt-in alternative to the
// sig360 contour signature. Locates the object pose, then reuses the SAME
// anchor-morph + caliper measurement as the sig360 path.
// ===========================================================================


// ---------------------------------------------------------------------------
// __shape_cache: the trained FeatureSet, serialised into the def.
//
// What is stored is exactly what extractFeatures produced plus the crop it was
// produced from -- NOT the reference image. On load we still imread the sidecar
// (ROI refine needs the pixels) but skip Otsu + connectedComponents + the
// feature extraction itself, and, more importantly, we get the SAME features
// every time instead of whatever the current extractor would derive.
//
// Flat number arrays rather than packed base64: 218 features is ~12KB of JSON,
// which is cheap enough that being readable and endian-free wins.
// ---------------------------------------------------------------------------

// Everything that would change the extracted features. If any of it moves, the
// cache is stale and we re-extract -- loudly, never silently.
// THE ROI POINTS ARE NOT PART OF THIS.
//
// They used to be, and it cost a re-extraction for something that does not
// change a single extracted feature. sbm::extractFeatures never sees them: they
// are attached to the FeatureSet afterwards as user_opt_points, and the CACHE
// PATH ALREADY REBUILDS THEM FROM THE DEF on every load (see the note beside
// cached.user_opt_points -- it has to, because the def may have been edited
// since the cache was written).
//
// So a def whose only change was an ROI point had its whole feature set
// invalidated, and outside the studio re-extraction is refused -- meaning the
// def quietly fell back to sig360 for a setting that was never a feature input.
//
// `legacy` reproduces the old string so a cache written before this change is
// still accepted: the features in it are correct, they were only fingerprinted
// against something that did not belong. Remove the parameter once no def in
// the field carries a v1-with-roi cache.
static std::string shape_cache_fingerprint(const cv::Mat &templ,
                                           int num_features, const std::vector<int> &pyrT,
                                           float weak, float strong,
                                           const std::vector<acv_XY> &roi_pts, bool roi_set,
                                           float angle_offset_deg, bool legacy = false)
{
  // Image identity: dimensions plus a cheap content sum. Not cryptographic --
  // it only has to notice "somebody swapped the reference picture".
  double sum = (templ.empty() ? 0.0 : cv::sum(templ)[0]);
  char buf[512];
  std::string pyr;
  for (size_t i = 0; i < pyrT.size(); i++) pyr += std::to_string(pyrT[i]) + ",";
  if (!legacy)
  {
    snprintf(buf, sizeof(buf), "v1|%dx%d|%.0f|nf%d|T%s|w%.2f|s%.2f|ao%.4f",
             templ.cols, templ.rows, sum, num_features, pyr.c_str(), weak, strong,
             angle_offset_deg);
    return std::string(buf);
  }
  // The pre-2026-08-30 string, kept only so an existing cache still matches.
  snprintf(buf, sizeof(buf), "v1|%dx%d|%.0f|nf%d|T%s|w%.2f|s%.2f|roi%d:%zu|ao%.4f",
           templ.cols, templ.rows, sum, num_features, pyr.c_str(), weak, strong,
           roi_set ? 1 : 0, roi_pts.size(), angle_offset_deg);
  std::string fp(buf);
  for (const acv_XY &p : roi_pts)
  {
    snprintf(buf, sizeof(buf), "|%.4f,%.4f", p.x, p.y);
    fp += buf;
  }
  return fp;
}

// ---------------------------------------------------------------------------
// SELF-CONTAINED DEFS: the pixels ROI refine needs, and nothing else.
//
// The def used to carry a feature set but not the picture it was taken from, so
// locating still needed the sidecar .png on disk -- and the whole crop of it.
// For a part that fills a 5 MP sensor that is 3.6 MB of base64 per def.
//
// It is also far more than the refiner reads. Each selected point is touched
// over +/-(kDefaultROIHalf + search_extra) = +/-25 px, so what actually matters
// is a small window per point. Eight of those is ~20 kB of PNG REGARDLESS of
// how big the part is -- 176x smaller than the crop, and constant.
//
// The consequence is deliberate rather than a limitation: a def stored this way
// must also carry its POINT SELECTION, because auto-selection scores candidates
// by reading the image around each one, and outside the stored windows there is
// nothing to read. That is the same thing the operator is doing when they check
// that a feature point does not appear where it must not -- the selection IS
// the curated artifact, so freezing the pixels and freezing the choice are one
// act rather than two.
static const int kRoiTileHalf = 28;   // 25 read + 2 for the 3x3 blur + 1 spare

static bool b64_decode(const char *in, std::vector<unsigned char> &out)
{
  static int8_t rev[256];
  static bool init = false;
  if (!init)
  {
    memset(rev, -1, sizeof(rev));
    static const char *tbl =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for (int i = 0; i < 64; i++) rev[(unsigned char)tbl[i]] = (int8_t)i;
    init = true;
  }
  out.clear();
  if (in == NULL) return false;
  int acc = 0, bits = 0;
  for (const char *p = in; *p != 0; p++)
  {
    if (*p == '=' || *p == '\n' || *p == '\r' || *p == ' ') continue;
    int8_t v = rev[(unsigned char)*p];
    if (v < 0) return false;
    acc = (acc << 6) | v; bits += 6;
    if (bits >= 8) { bits -= 8; out.push_back((unsigned char)((acc >> bits) & 0xFF)); }
  }
  return true;
}

// The points this def will refine with, decided once here rather than at every
// match. user_opt_points when the def named them; otherwise whatever the
// selector would have chosen, frozen at the defaults the matcher uses.
static std::vector<cv::Point2f> roi_points_to_freeze(sbm::FeatureSet &fs)
{
  if (fs.user_opt_points_set) return fs.user_opt_points;
  return fs.selectOptimizedPoints(sbm::kDefaultOptPointsPublic, -1.0f, false);
}

// One PNG holding every window side by side, plus where each one came from.
static cJSON *roi_tiles_serialise(sbm::FeatureSet &fs)
{
  if (fs.templ_image.empty()) return NULL;
  std::vector<cv::Point2f> sel = roi_points_to_freeze(fs);
  if (sel.empty()) return NULL;

  const int H = kRoiTileHalf, S = 2 * H;
  if (fs.templ_image.cols < S || fs.templ_image.rows < S) return NULL;
  const float tcx = fs.templ_width / 2.0f, tcy = fs.templ_height / 2.0f;

  cJSON *o = cJSON_CreateObject();
  cJSON_AddNumberToObject(o, "half", H);
  cJSON *at  = cJSON_AddArrayToObject(o, "at");    // tile top-left, template px
  cJSON *pts = cJSON_AddArrayToObject(o, "pts");   // the frozen selection

  std::vector<cv::Mat> tiles;
  for (size_t i = 0; i < sel.size(); i++)
  {
    int tx = (int)std::lround(sel[i].x + tcx) - H;
    int ty = (int)std::lround(sel[i].y + tcy) - H;
    // Clamp so the window is whole. A clipped tile would silently change what
    // the refiner sees against the run that produced it.
    tx = std::max(0, std::min(fs.templ_image.cols - S, tx));
    ty = std::max(0, std::min(fs.templ_image.rows - S, ty));
    tiles.push_back(fs.templ_image(cv::Rect(tx, ty, S, S)).clone());
    cJSON *a = cJSON_CreateArray();
    cJSON_AddItemToArray(a, cJSON_CreateNumber(tx));
    cJSON_AddItemToArray(a, cJSON_CreateNumber(ty));
    cJSON_AddItemToArray(at, a);

    // The nearest refine point, carried with the selection. Match time looks it
    // up by proximity for the constraint normal and the cornerness; storing the
    // one that answers means the dense candidate set -- hundreds of points that
    // exist only to be searched -- does not have to travel at all.
    int best = -1; float bd = 1e18f;
    for (size_t k = 0; k < fs.refine_points.size(); k++)
    {
      float dx = sel[i].x - fs.refine_points[k].px;
      float dy = sel[i].y - fs.refine_points[k].py;
      float d = dx * dx + dy * dy;
      if (d < bd) { bd = d; best = (int)k; }
    }
    const sbm::FeatureSet::RefinePt *rp = (best >= 0) ? &fs.refine_points[best] : NULL;
    cJSON *pj = cJSON_CreateArray();
    cJSON_AddItemToArray(pj, cJSON_CreateNumber(sel[i].x));
    cJSON_AddItemToArray(pj, cJSON_CreateNumber(sel[i].y));
    cJSON_AddItemToArray(pj, cJSON_CreateNumber(rp ? rp->nx : 0.0f));
    cJSON_AddItemToArray(pj, cJSON_CreateNumber(rp ? rp->ny : 0.0f));
    cJSON_AddItemToArray(pj, cJSON_CreateNumber(rp ? rp->cornerness : 0.0f));
    cJSON_AddItemToArray(pj, cJSON_CreateNumber(rp ? (double)rp->type : 0.0));
    cJSON_AddItemToArray(pts, pj);
  }

  cv::Mat strip;
  cv::hconcat(tiles, strip);
  std::vector<unsigned char> buf;
  std::vector<int> params;
  params.push_back(cv::IMWRITE_PNG_COMPRESSION);
  params.push_back(9);
  // LOSSLESS, and it has to be. The refiner fits an edge to sub-pixel; a lossy
  // codec moves the intensities it fits to, and the answer moves with them.
  if (!cv::imencode(".png", strip, buf, params)) { cJSON_Delete(o); return NULL; }
  std::string b64 = base64_encode(NULL, buf.data(), buf.size());
  cJSON_AddStringToObject(o, "png", b64.c_str());
  return o;
}

// Rebuild the FeatureSet's picture from the windows: a full-size image with the
// tiles painted back where they came from. Every reader indexes templ_image by
// absolute template coordinates and only ever touches the stored windows, so
// nothing downstream has to know the rest of it was never there.
static bool roi_tiles_load(cJSON *roi, sbm::FeatureSet &fs, int tw, int th)
{
  if (roi == NULL || tw <= 0 || th <= 0) return false;
  cJSON *jh = cJSON_GetObjectItem(roi, "half");
  cJSON *at = cJSON_GetObjectItem(roi, "at");
  cJSON *pt = cJSON_GetObjectItem(roi, "pts");
  cJSON *pg = cJSON_GetObjectItem(roi, "png");
  if (!cJSON_IsNumber(jh) || !cJSON_IsArray(at) || !cJSON_IsArray(pt) ||
      !cJSON_IsString(pg)) return false;
  const int H = (int)jh->valuedouble, S = 2 * H;
  const int n = cJSON_GetArraySize(at);
  if (H <= 0 || n <= 0 || cJSON_GetArraySize(pt) != n) return false;

  std::vector<unsigned char> raw;
  if (!b64_decode(pg->valuestring, raw)) return false;
  cv::Mat strip = cv::imdecode(raw, cv::IMREAD_GRAYSCALE);
  if (strip.empty() || strip.rows != S || strip.cols != S * n) return false;

  fs.templ_width = tw; fs.templ_height = th;
  fs.templ_image = cv::Mat::zeros(th, tw, CV_8U);
  fs.refine_points.clear();
  fs.user_opt_points.clear();

  for (int i = 0; i < n; i++)
  {
    cJSON *a = cJSON_GetArrayItem(at, i);
    if (!cJSON_IsArray(a) || cJSON_GetArraySize(a) != 2) return false;
    int tx = (int)cJSON_GetArrayItem(a, 0)->valuedouble;
    int ty = (int)cJSON_GetArrayItem(a, 1)->valuedouble;
    if (tx < 0 || ty < 0 || tx + S > tw || ty + S > th) return false;
    strip(cv::Rect(i * S, 0, S, S)).copyTo(fs.templ_image(cv::Rect(tx, ty, S, S)));

    cJSON *pj = cJSON_GetArrayItem(pt, i);
    if (!cJSON_IsArray(pj) || cJSON_GetArraySize(pj) != 6) return false;
    sbm::FeatureSet::RefinePt rp;
    rp.px = (float)cJSON_GetArrayItem(pj, 0)->valuedouble;
    rp.py = (float)cJSON_GetArrayItem(pj, 1)->valuedouble;
    rp.nx = (float)cJSON_GetArrayItem(pj, 2)->valuedouble;
    rp.ny = (float)cJSON_GetArrayItem(pj, 3)->valuedouble;
    rp.cornerness = (float)cJSON_GetArrayItem(pj, 4)->valuedouble;
    rp.type = (cJSON_GetArrayItem(pj, 5)->valuedouble >= 0.5)
              ? sbm::FeatureSet::RefinePt::CORNER
              : sbm::FeatureSet::RefinePt::EDGE;
    fs.refine_points.push_back(rp);
    fs.user_opt_points.push_back(cv::Point2f(rp.px, rp.py));
  }
  fs.user_opt_points_set = true;
  return true;
}

static cJSON *shape_levels_serialise(const sbm::FeatureSet &fs)
{
  cJSON *lv = cJSON_CreateArray();
  for (const auto &L : fs.levels)
  {
    cJSON *e = cJSON_CreateObject();
    cJSON_AddNumberToObject(e, "level", L.level);
    cJSON_AddNumberToObject(e, "tl_x",  L.tl_x);
    cJSON_AddNumberToObject(e, "tl_y",  L.tl_y);
    cJSON_AddNumberToObject(e, "w",     L.width);
    cJSON_AddNumberToObject(e, "h",     L.height);
    // Flat [x,y,label,theta,cornerness] * n
    cJSON *f = cJSON_AddArrayToObject(e, "f");
    for (const auto &ft : L.features)
    {
      cJSON_AddItemToArray(f, cJSON_CreateNumber(ft.x));
      cJSON_AddItemToArray(f, cJSON_CreateNumber(ft.y));
      cJSON_AddItemToArray(f, cJSON_CreateNumber(ft.label));
      cJSON_AddItemToArray(f, cJSON_CreateNumber(ft.theta));
      cJSON_AddItemToArray(f, cJSON_CreateNumber(ft.cornerness));
    }
    cJSON_AddItemToArray(lv, e);
  }
  return lv;
}

// Returns the feature total, or -1 when malformed.
static int shape_levels_load(cJSON *lv, sbm::FeatureSet &fs)
{
  if (!cJSON_IsArray(lv) || cJSON_GetArraySize(lv) == 0) return -1;
  fs.levels.clear();
  int nf_total = 0;
  cJSON *e = NULL;
  cJSON_ArrayForEach(e, lv)
  {
    sbm::FeatureSet::PyramidLevel L;
    L.level = (int)JFetch_NUMBER_ex(e, "level", 0);
    L.tl_x  = (int)JFetch_NUMBER_ex(e, "tl_x", 0);
    L.tl_y  = (int)JFetch_NUMBER_ex(e, "tl_y", 0);
    L.width = (int)JFetch_NUMBER_ex(e, "w", 0);
    L.height= (int)JFetch_NUMBER_ex(e, "h", 0);
    cJSON *f = cJSON_GetObjectItem(e, "f");
    if (!cJSON_IsArray(f) || (cJSON_GetArraySize(f) % 5) != 0) return -1;
    int n = cJSON_GetArraySize(f) / 5;
    L.features.reserve(n);
    for (int i = 0; i < n; i++)
    {
      sbm::FeatureSet::Feature ft;
      ft.x          = (int)  cJSON_GetArrayItem(f, i*5+0)->valuedouble;
      ft.y          = (int)  cJSON_GetArrayItem(f, i*5+1)->valuedouble;
      ft.label      = (int)  cJSON_GetArrayItem(f, i*5+2)->valuedouble;
      ft.theta      = (float)cJSON_GetArrayItem(f, i*5+3)->valuedouble;
      ft.cornerness = (float)cJSON_GetArrayItem(f, i*5+4)->valuedouble;
      L.features.push_back(ft);
    }
    nf_total += n;
    fs.levels.push_back(std::move(L));
  }
  return nf_total;
}

// The optional "scaled" block: features re-extracted from the template resized by
// shape_match_scale, so the down-scaled detector matches features selected and
// oriented at ITS resolution instead of the full-res set with halved coordinates.
// {scale, w, h, levels}. Absent -> the matcher coordinate-scales (as before).
static cJSON *shape_scaled_serialise(const sbm::FeatureSet &fs, float scale)
{
  cJSON *o = cJSON_CreateObject();
  cJSON_AddNumberToObject(o, "scale", scale);
  cJSON_AddNumberToObject(o, "w", fs.templ_width);
  cJSON_AddNumberToObject(o, "h", fs.templ_height);
  cJSON_AddItemToObject(o, "levels", shape_levels_serialise(fs));
  return o;
}
static bool shape_scaled_load(cJSON *cache, sbm::FeatureSet &fs, float &scale)
{
  cJSON *o = cache ? cJSON_GetObjectItem(cache, "scaled") : NULL;
  if (!o || !cJSON_IsObject(o)) return false;
  scale = (float)JFetch_NUMBER_ex(o, "scale", 0);
  fs.templ_width  = (int)JFetch_NUMBER_ex(o, "w", 0);
  fs.templ_height = (int)JFetch_NUMBER_ex(o, "h", 0);
  if (!(scale > 0.1f && scale < 1.0f) || fs.templ_width <= 0) return false;
  return shape_levels_load(cJSON_GetObjectItem(o, "levels"), fs) >= 16;
}

static cJSON *shape_cache_serialise(sbm::FeatureSet &fs, const cv::Rect &crop,
                                    const cv::Point2f &origin_in_crop,
                                    const std::string &fingerprint,
                                    const sbm::FeatureSet *scaled = NULL, float scaled_at = 0.0f)
{
  cJSON *o = cJSON_CreateObject();
  cJSON_AddNumberToObject(o, "ver", 1);
  cJSON_AddStringToObject(o, "fp", fingerprint.c_str());
  cJSON *c = cJSON_AddArrayToObject(o, "crop");
  cJSON_AddItemToArray(c, cJSON_CreateNumber(crop.x));
  cJSON_AddItemToArray(c, cJSON_CreateNumber(crop.y));
  cJSON_AddItemToArray(c, cJSON_CreateNumber(crop.width));
  cJSON_AddItemToArray(c, cJSON_CreateNumber(crop.height));
  cJSON *og = cJSON_AddArrayToObject(o, "origin");
  cJSON_AddItemToArray(og, cJSON_CreateNumber(origin_in_crop.x));
  cJSON_AddItemToArray(og, cJSON_CreateNumber(origin_in_crop.y));
  // tw/th are NOT written. They were always crop.width/height -- checked across
  // every def on this machine, 11 of 11 identical -- because the template IS the
  // crop. Two names for one number is two things that can disagree, and the one
  // that would win is whichever the reader happened to use.

  cJSON_AddItemToObject(o, "levels", shape_levels_serialise(fs));
  if (scaled != NULL && !scaled->levels.empty() && scaled_at > 0.1f && scaled_at < 1.0f)
    cJSON_AddItemToObject(o, "scaled", shape_scaled_serialise(*scaled, scaled_at));

  // The pixels, so this def stops needing the picture it was made from.
  // Absent for a feature set with no template image (nothing to cut windows
  // out of), and then the def behaves exactly as it did before.
  cJSON *roi = roi_tiles_serialise(fs);
  if (roi != NULL) cJSON_AddItemToObject(o, "roi", roi);
  return o;
}

// Returns true when the cache is present and well-formed. THE FINGERPRINT IS
// NOT A GATE.
//
// It used to be: a mismatch refused the cache, and outside the studio implicit
// re-extraction is off, so the def silently fell back to sig360 -- a different
// localizer, for a def that carries a perfectly good trained model.
//
// The cache IS the trained model. Producing it is an explicit act (generate
// features in the SBM studio), and the fields the fingerprint covers -- feature
// count, pyramid, the two thresholds, the angle offset -- are inputs to THAT
// act and to nothing else. Once the model exists they describe how it was made,
// not whether it is usable. Refusing to load a model because the recipe that
// would produce a DIFFERENT model has changed is a category error, and its
// failure mode is the worst kind: the machine keeps running, on another
// localizer, saying nothing anyone would notice.
//
// It also never worked as advertised. Every def in the field is stamped with
// the pre-2026-08-30 string, so this check failed on EVERY load and a second,
// looser comparison rescued it -- while the log said "cache stale;
// re-extracting", which was not what happened and had been printing for weeks.
//
// What still refuses a cache is what actually makes it unusable: wrong version,
// malformed structure, or (at the call site) a crop that does not fit the
// reference image. A fingerprint difference is now reported and no more. It is
// real information -- somebody changed an extraction parameter, or swapped the
// picture -- and the answer to it is to press regenerate, not to have the
// machine quietly change localizer underneath the operator.
// The stored fingerprint's PARAMETER fields, checked without the picture.
//
// A self-contained def never recomputes its fingerprint (that needs the image),
// so the extraction knobs it carries -- shape_num_features, shape_pyramid_T,
// shape_weak_thres, shape_strong_thres -- were compared with nothing. Edit one
// and save: the def says 32 features and runs 128, forever, silently. The
// tuner's first run "accepted" exactly that on 148 recipes. The number fields
// are | separated in a fixed order, so the def's current values can be matched
// against the stamp as a substring; the image sum is left alone. Returns the
// stamp's parameter segment when it differs, empty when it matches or the stamp
// is not in the v1 format.
static std::string shape_cache_fp_param_mismatch(const std::string &fp, int num_features,
                                                 const std::vector<int> &pyrT,
                                                 float weak, float strong)
{
  if (fp.compare(0, 3, "v1|") != 0) return std::string();
  std::string pyr;
  for (size_t i = 0; i < pyrT.size(); i++) pyr += std::to_string(pyrT[i]) + ",";
  char buf[160];
  snprintf(buf, sizeof(buf), "|nf%d|T%s|w%.2f|s%.2f|", num_features, pyr.c_str(), weak, strong);
  if (fp.find(buf) != std::string::npos) return std::string();
  size_t a = fp.find("|nf"); size_t b = (a == std::string::npos) ? a : fp.find("|ao", a);
  return (a == std::string::npos) ? fp : fp.substr(a, b == std::string::npos ? std::string::npos : b - a + 1);
}

static bool shape_cache_load(cJSON *cache, const std::string &fingerprint,
                             sbm::FeatureSet &fs, cv::Rect &crop,
                             cv::Point2f &origin_in_crop)
{
  if (cache == NULL || !cJSON_IsObject(cache)) return false;
  cJSON *v = cJSON_GetObjectItem(cache, "ver");
  if (!v || v->valuedouble != 1) { LOGW("[shape] cache ver mismatch; re-extracting"); return false; }
  cJSON *fp = cJSON_GetObjectItem(cache, "fp");
  // An EMPTY fingerprint means the caller had nothing to compare with, not that
  // the comparison failed. The self-contained path passes one: computing a
  // fingerprint needs the reference image, and that path exists precisely so
  // the image is not needed. Reporting "stamped with different extraction
  // parameters || now: " on every such load would be a warning about a
  // comparison that never happened.
  if (!fingerprint.empty() && (!fp || !cJSON_IsString(fp) || fingerprint != fp->valuestring))
  {
    // Print BOTH, because "stale" alone does not say whether a parameter moved
    // by design or the reference picture was replaced -- and the answer decides
    // whether one def needs regenerating or every def in the fleet does. The
    // fields are | separated and in a fixed order, so the differing one is
    // visible by eye without tooling.
    // A warning, because it is worth seeing and worth acting on -- and only a
    // warning, because nothing here refuses anything.
    LOGW("[shape] cache was stamped with different extraction parameters; using it "
         "as-is (regenerate the features to re-extract) || was: %s || now: %s",
         (fp && cJSON_IsString(fp)) ? fp->valuestring : "(absent)",
         fingerprint.c_str());
    // Also on stderr under SHAPE_DBG: the ring log is not reachable from a
    // shell, and this is the message that says whether ONE def needs
    // regenerating or every def does.
    if (getenv("SHAPE_DBG"))
      fprintf(stderr, "[SHAPE_DBG] cache fingerprint differs (loading anyway)\n  was: %s\n  now: %s\n",
              (fp && cJSON_IsString(fp)) ? fp->valuestring : "(absent)",
              fingerprint.c_str());
    // and carry on loading it.
  }
  cJSON *c = cJSON_GetObjectItem(cache, "crop");
  cJSON *og = cJSON_GetObjectItem(cache, "origin");
  cJSON *lv = cJSON_GetObjectItem(cache, "levels");
  if (!cJSON_IsArray(c) || cJSON_GetArraySize(c) != 4 ||
      !cJSON_IsArray(og) || cJSON_GetArraySize(og) != 2 ||
      !cJSON_IsArray(lv) || cJSON_GetArraySize(lv) == 0)
  { LOGW("[shape] cache malformed; re-extracting"); return false; }

  crop = cv::Rect((int)cJSON_GetArrayItem(c,0)->valuedouble, (int)cJSON_GetArrayItem(c,1)->valuedouble,
                  (int)cJSON_GetArrayItem(c,2)->valuedouble, (int)cJSON_GetArrayItem(c,3)->valuedouble);
  origin_in_crop = cv::Point2f((float)cJSON_GetArrayItem(og,0)->valuedouble,
                               (float)cJSON_GetArrayItem(og,1)->valuedouble);
  // The template's size is the crop's size, by construction: templ_use is
  // templ(cropRect). Read from the one field that says it.
  fs.templ_width  = crop.width;
  fs.templ_height = crop.height;
  int nf_total = shape_levels_load(lv, fs);
  if (nf_total < 0) { LOGW("[shape] cache level malformed; re-extracting"); return false; }
  if (nf_total < 16) { LOGW("[shape] cache has only %d features; re-extracting", nf_total); return false; }
  LOGI("[shape] loaded %d features from def cache (no re-extraction)", nf_total);
  // The cache-HIT counterpart of the "cache stale" line above. Without it
  // stderr shows identical template setup whether the cache was used or
  // silently re-extracted -- which is exactly the pair you need to tell
  // apart when a def is reported as falling back to sig360.
  if (getenv("SHAPE_DBG"))
    fprintf(stderr, "[SHAPE_DBG] cache HIT: %d features from def, no extraction%c", nf_total, 10);
  return true;
}

// May this process extract line2Dup features right now?
//
// Default NO. The SF handler -- the core's side of the studio's 生成特徵點 --
// opens the window around one parse and closes it again, so extraction happens
// exactly where an operator asked for it and nowhere else. See the note at the
// extraction site for why implicit extraction is worse than slow.
static bool g_shape_extract_allowed = false;
// "Ignore whatever cache the def carries and extract fresh." Only 生成特徵點
// sets it. Without a way to say this, a def whose cache is unusable can never
// be repaired from the studio: the cache would be taken, fail or return
// something stale, and pressing the button again would do exactly the same.
static bool g_shape_force_extract = false;
bool shape_force_extract() { return g_shape_force_extract; }

bool shape_extract_allowed()
{
  // ARMED 2026-08-26, after the test it was waiting on.
  //
  // The question was whether a cache produced by this build loads back and
  // builds a working model, and it could only be answered at a machine. It was:
  // 生成特徵點 then save, then --insp with this refusal ARMED --
  //
  //   objects=1  sim 0.9935  rot -0.1395 deg  cx 15.026 cy 9.305
  //   searchPoints 9/9 ok, 3 judgements, none NG or NA
  //
  // The gate did not fire, so the cache was taken; the pose lands 0.0124 deg
  // and a few microns from def_image_reg, which is the localization error and
  // not a fault.
  //
  // (INSP_AREA_BYPASS=1 was needed for that run and is not part of the result:
  // machine_setting's inspection_region is x1269 w285 while the part in the
  // TRAINING image sits at x920-1244, so the station filter -- correctly --
  // excluded it. --insp enforces the station; the II path deliberately does
  // not. That is the whole reason an earlier note here called --insp broken
  // for SBM defs. It is not.)
  //
  // SBM_ALLOW_IMPLICIT_EXTRACT is the escape hatch: an env var rather than a
  // def key so it cannot be baked into a recipe and forgotten, and it says so
  // in the log every time.
  static int env = -1;
  if (env < 0) env = (getenv("SBM_ALLOW_IMPLICIT_EXTRACT") != NULL) ? 1 : 0;
  if (env == 1)
  {
    LOGW_EVERY_N(20, "[shape] SBM_ALLOW_IMPLICIT_EXTRACT is set: extracting "
                     "features outside the studio. Features generated this way "
                     "are not in any def -- save from the studio to make them real.");
    return true;
  }
  return g_shape_extract_allowed;
}

// Scoped, so the window cannot be left open by an early return or a throw --
// and AddMatchingFeature throws on a def this build cannot parse.
ShapeExtractWindow::ShapeExtractWindow(bool force)
{
  prev = g_shape_extract_allowed; prevForce = g_shape_force_extract;
  g_shape_extract_allowed = true; g_shape_force_extract = force;
}
ShapeExtractWindow::~ShapeExtractWindow() { g_shape_extract_allowed = prev; g_shape_force_extract = prevForce; }

void FeatureManager_sig360_circle_line::liftShapeForUI(
    const sbm::FeatureSet &fs, const cv::Rect &crop,
    float reg_sin, float reg_cos, float reg_flip_f, const cv::Point2f &originPx)
{
  shape_feat_mm.clear();
  shape_roi_mm.clear();
  if (!(def_mmpp > 0)) return;
  auto px_to_obj = [&](float fx, float fy) {
    acv_XY full = { fx + (float)crop.x, fy + (float)crop.y };
    return PixDomain_TO_TemplateDomain(full, reg_sin, reg_cos, reg_flip_f,
                                       acv_XY(originPx.x, originPx.y), def_mmpp);
  };
  if (!fs.levels.empty())
  {
    const auto &lv = fs.levels[0];
    shape_feat_mm.reserve(lv.features.size());
    for (const auto &f : lv.features)
      shape_feat_mm.push_back(px_to_obj((float)(f.x + lv.tl_x), (float)(f.y + lv.tl_y)));
  }
  const float tcx = crop.width / 2.0f, tcy = crop.height / 2.0f;
  // THE SAME COUNT THE MATCHER ASKS FOR, not 16.
  //
  // selectOptimizedPoints caches by max_points and the first call wins: a
  // cached 16 satisfies a later request for 8, so this preview used to decide
  // what the localizer ran with. Opening the studio changed the machine's
  // behaviour, and the points on screen were never the points in use.
  std::vector<cv::Point2f> rpts =
      const_cast<sbm::FeatureSet &>(fs).selectOptimizedPoints(sbm::kDefaultOptPointsPublic);
  shape_roi_mm.reserve(rpts.size());
  for (const auto &rp : rpts)
    shape_roi_mm.push_back(px_to_obj(rp.x + tcx, rp.y + tcy));
}

std::string FeatureManager_sig360_circle_line::shapeTemplatePath() const
{
  // Resolve the template image path, in priority order:
  //   1. "_ref_image_path": a FULL path supplied at runtime (e.g. the WebUI stamps it
  //      into the def-info it sends), so the saved def stays path-free / portable.
  //   2. "reference_image" (relative) resolved against the def's dir.
  //   3. "<def-base>.png" derived from the def path (_def_path / VISSELE_DEF_PATH).
  std::string base = !def_path.empty() ? def_path
                     : (getenv("VISSELE_DEF_PATH") ? std::string(getenv("VISSELE_DEF_PATH")) : std::string());
  std::string png;
  if (!ref_image_path.empty())
  {
    png = ref_image_path;
  }
  else if (!reference_image_name.empty())
  {
    std::string dir;
    size_t slash = base.find_last_of("/\\");
    if (slash != std::string::npos) dir = base.substr(0, slash + 1);
    png = dir + reference_image_name;
  }
  else if (!base.empty())
  {
    size_t dot = base.find_last_of('.');
    png = (dot == std::string::npos ? base : base.substr(0, dot)) + ".png";
  }
  return png;
}

// Reference picture + part region for sbm-lite. The region is the one feature
// extraction uses (include polygons, else the sig360 silhouette; cut by the
// localization ROI and the exclude polygons), rendered through the same
// template->pixel transform. No Otsu fallback: a def without either has no
// stated part region, and guessing one here would teach the backlight frame.
void FeatureManager_sig360_circle_line::trainLiteLocator()
{
  auto fail = [&](const std::string &why) {
    snprintf(shape_lite_reason, sizeof(shape_lite_reason), "%.150s", why.c_str());
    LOGE("[lite] not running, the SBM matcher locates instead: %s", shape_lite_reason);
  };
  if (!LiteLocator::available()) { fail("this build has no sbm-lite"); return; }
  if (!has_reg || def_mmpp <= 0) { fail("the def has no def_image_reg / mmpp"); return; }
  const std::string png = shapeTemplatePath();
  if (png.empty()) { fail("no path to the reference picture"); return; }
  cv::Mat templ = cv::imread(png, cv::IMREAD_GRAYSCALE);
  if (templ.empty()) { fail("cannot read the reference picture " + png); return; }

  const acv_XY o(reg_center_mm.x / def_mmpp, reg_center_mm.y / def_mmpp);
  const float rs = -sinf(reg_angle_rad), rc = cosf(reg_angle_rad), rf = reg_flipped ? -1.0f : 1.0f;
  auto fill = [&](cv::Mat &m, const vector<acv_XY> &poly, int v) {
    std::vector<cv::Point> px;
    for (const acv_XY &q : poly)
    {
      acv_XY t = TemplateDomain_TO_PixDomain(q, rs, rc, rf, o, def_mmpp);
      px.push_back(cv::Point((int)lround(t.x), (int)lround(t.y)));
    }
    if (px.size() < 3) return false;
    std::vector<std::vector<cv::Point>> ps{px};
    cv::fillPoly(m, ps, cv::Scalar(v));
    return true;
  };
  cv::Mat mask = cv::Mat::zeros(templ.size(), CV_8U);
  bool any = false;
  for (const auto &poly : loc_incl_mm) any |= fill(mask, poly, 255);
  if (!any)
  {
    vector<acv_XY> sil;
    for (const acv_XY &r : raw_sig_radius)
      if (r.x > 1e-4f) sil.push_back(acv_XY(r.x * cosf(r.y), r.x * sinf(r.y)));
    any = fill(mask, sil, 255);
  }
  if (!any) { fail("the def has no part region (localization_include)"); return; }
  cv::dilate(mask, mask, cv::getStructuringElement(cv::MORPH_ELLIPSE, cv::Size(11, 11)));
  if (!loc_roi_mm.empty())
  {
    cv::Mat roi = cv::Mat::zeros(templ.size(), CV_8U);
    if (fill(roi, loc_roi_mm, 255)) cv::bitwise_and(mask, roi, mask);
  }
  for (const auto &poly : loc_excl_mm) fill(mask, poly, 0);

  // Bench: SHAPE_LITE_DUMP=<dir> writes exactly what sbm-lite is taught from.
  if (const char *d = getenv("SHAPE_LITE_DUMP"))
  {
    std::string b = png.substr(png.find_last_of("/\\") + 1); b = std::string(d) + "/" + b.substr(0, b.find_last_of('.'));
    cv::imwrite(b + "_mask.png", mask);
    if (FILE *f = fopen((b + ".txt").c_str(), "w")) { fprintf(f, "%.4f %.4f %d %.4f\n", o.x, o.y, matching_face, matching_angle_margin * 180.0f / (float)M_PI); fclose(f); }
  }
  lite_templ = templ; lite_mask = mask; lite_origin = cv::Point2f(o.x, o.y);
  buildLiteLocator(1.0f);
}

// Teaching takes about a second (with several results allowed it also measures
// its own acceptance gate on noisy copies), and this runs at every def PARSE --
// every studio test, every sweep step. A locator is a pure function of the
// pixels, the region and the options and is read-only afterwards, so the last few
// are kept and shared. Keyed by content, never by path: a recaptured picture
// under the same name is a different key.
static uint64_t lite_hash(uint64_t h, const void *d, size_t n)
{
  const uint8_t *b = (const uint8_t *)d; uint64_t w;
  for (; n >= 8; n -= 8, b += 8) { memcpy(&w, b, 8); h = (h ^ w) * 0x9E3779B97F4A7C15ull; h ^= h >> 29; }
  for (; n; n--, b++) h = (h ^ *b) * 0x100000001B3ull;
  return h;
}
static std::mutex g_lite_cache_mutex;
static std::vector<std::pair<std::string, std::shared_ptr<LiteLocator>>> g_lite_cache;

bool FeatureManager_sig360_circle_line::buildLiteLocator(float scale)
{
  liteLocator.reset(); shape_lite_reason[0] = 0;
  cv::Mat t = lite_templ, m = lite_mask;
  cv::Point2f o = lite_origin;
  if (fabsf(scale - 1.0f) >= 1e-3f)
  {
    cv::resize(lite_templ, t, cv::Size(), scale, scale, scale < 1 ? cv::INTER_AREA : cv::INTER_CUBIC);
    cv::resize(lite_mask, m, t.size(), 0, 0, cv::INTER_NEAREST);
    o = cv::Point2f((o.x + 0.5f) * scale - 0.5f, (o.y + 0.5f) * scale - 0.5f);
  }
  LiteLocator::Options opt;
  opt.face = matching_face;
  opt.max_results = shape_lite_max_results;
  opt.region_cuts = !loc_roi_mm.empty() || !loc_excl_mm.empty();
  opt.region_loose = loc_incl_mm.empty();
  if (matching_angle_margin > 0 && matching_angle_margin < (float)M_PI - 1e-4f)
  { // same window, same frame as buildShapeMatcher: the raw rotation
    opt.angle_centre = (matching_angle_offset - reg_angle_rad) * 180.0f / (float)M_PI;
    opt.angle_half   = matching_angle_margin * 180.0f / (float)M_PI;
  }
  char key[200];
  {
    uint64_t h = 1469598103934665603ull;
    for (int y = 0; y < t.rows; y++) { h = lite_hash(h, t.ptr(y), t.cols); h = lite_hash(h, m.ptr(y), m.cols); }
    snprintf(key, sizeof(key), "%016llx %dx%d o%.4f,%.4f f%d a%.4f,%.4f n%d c%d%d", (unsigned long long)h, t.cols, t.rows,
             o.x, o.y, opt.face, opt.angle_centre, opt.angle_half, opt.max_results, (int)opt.region_cuts, (int)opt.region_loose);
    std::lock_guard<std::mutex> lock(g_lite_cache_mutex);
    for (auto &c : g_lite_cache) if (c.first == key) { liteLocator = c.second; return true; }
  }
  auto L = std::make_shared<LiteLocator>();
  std::string err;
  if (!L->teach(t, m, o, opt, err))
  {
    snprintf(shape_lite_reason, sizeof(shape_lite_reason), "teach failed: %.130s", err.c_str());
    LOGE("[lite] not running, the SBM matcher locates instead: %s", shape_lite_reason);
    return false;
  }
  liteLocator = L;
  {
    std::lock_guard<std::mutex> lock(g_lite_cache_mutex);
    if (g_lite_cache.size() >= 4) g_lite_cache.erase(g_lite_cache.begin());
    g_lite_cache.push_back({key, L});
  }
  LOGI("[lite] taught at scale %.4f: %s", scale, L->describe().c_str());
  if (shape_nms_angle < 360.0f)
    LOGW("[lite] shape_nms_angle %.0f is ignored: sbm-lite reports one pose per place", shape_nms_angle);
  return true;
}

int FeatureManager_sig360_circle_line::trainShapeMatcher()
{
  shape_ready = false;
  shape_coarse_only = false;
  shapeMatcher.reset();
  shapeFeatureSet.reset();

  // A DEF THAT CARRIES ITS OWN PIXELS NEEDS NOTHING FROM DISK.
  //
  // Before any path is resolved, because the point is that there is no path:
  // the windows ROI refine reads are in the def, and so is the selection they
  // belong to. Everything below this -- imread, Otsu, connected components,
  // extraction -- exists to rebuild what such a def already contains.
  //
  // Regeneration still goes the long way round: re-extracting means looking at
  // the picture again, and stored windows are the old picture by definition.
  // def_mmpp is in the guard because both the registration origin and the UI
  // lift divide by it; without it there is no object frame to lift into.
  if (!shape_force_extract() && shape_cache_in != NULL && has_reg && def_mmpp > 0 &&
      cJSON_GetObjectItem(shape_cache_in, "roi") != NULL)
  {
    sbm::FeatureSet fsc;
    cv::Rect ccrop; cv::Point2f corg;
    // No fingerprint: computing one needs the image, and this path exists so
    // that the image is not needed. Nothing is being validated against inputs
    // here because nothing is being DERIVED from inputs -- the def is the
    // artifact, not a recipe for rebuilding it, so there is nothing to go
    // stale against.
    if (shape_cache_load(shape_cache_in, std::string(), fsc, ccrop, corg) &&
        roi_tiles_load(cJSON_GetObjectItem(shape_cache_in, "roi"), fsc,
                       fsc.templ_width, fsc.templ_height))
    {
      { sbm::FeatureSet sc; float at = 0; shapeScaledSet.reset(); shape_scaled_at = 0;
        if (shape_scaled_load(shape_cache_in, sc, at)) { shapeScaledSet = std::make_shared<sbm::FeatureSet>(sc); shape_scaled_at = at; } }
      fsc.setOrigin(corg.x, corg.y);
      // Same offset the disk path derives, from the same def field. The other
      // two origin sources down there (sig360 centre, Otsu blob) both need the
      // picture, so a def without def_image_reg cannot be self-contained --
      // which is why the guard above requires it.
      fsc.setAngleOffset(has_reg ? reg_angle_rad * 180.0f / (float)M_PI : 0.0f);
      shapeFeatureSet = std::make_shared<sbm::FeatureSet>(fsc);
      shape_crop = ccrop;
      shape_origin_in_crop = corg;
      int nv = buildShapeMatcher(1.0f);
      if (nv <= 0) { LOGE("[shape] addModel from a self-contained def failed (%d)", nv); return -1; }
      shape_ready = true;

      // THE STUDIO ASKS THE CORE FOR THESE. It does not compute them itself.
      //
      // This was skipped, reasoning that a machine running parts previews
      // nothing and curation happens in the studio where the picture is open
      // anyway. Both halves are true and the conclusion was still wrong:
      // opening the SBM studio sends an SF to ask what the def already locates
      // with, and an empty answer is indistinguishable, at that end, from an
      // extraction that produced nothing. A def loaded this way -- working,
      // accurate, verified against the truth -- greeted the operator with
      // "生成特徵失敗".
      //
      // Both lists are already in the FeatureSet; lifting them into object-frame
      // mm is one pass over data in memory and needs no picture.
      {
        const float rs = -sinf(reg_angle_rad), rc = cosf(reg_angle_rad);
        const float rf = reg_flipped ? -1.0f : 1.0f;
        const cv::Point2f org((float)(reg_center_mm.x / def_mmpp),
                              (float)(reg_center_mm.y / def_mmpp));
        liftShapeForUI(*shapeFeatureSet, ccrop, rs, rc, rf, org);
      }

      // The fingerprint the def already carries, handed back unchanged.
      //
      // getShapeFeaturePointsJson only emits shape_cache when this is set, so
      // leaving it empty meant an SF reply with no cache in it -- and the studio
      // patches edit_info.__shape_cache from that reply. Recomputing one here
      // would need the reference image, which is the whole point of not needing
      // it; carrying the def's own forward says exactly what it is.
      {
        cJSON *fpj = cJSON_GetObjectItem(shape_cache_in, "fp");
        shape_cache_fp = (fpj != NULL && cJSON_IsString(fpj) && fpj->valuestring != NULL)
                         ? std::string(fpj->valuestring) : std::string("self-contained");
        std::string was = shape_cache_fp_param_mismatch(shape_cache_fp, shape_num_features,
                                                        shape_pyramid_T, shape_weak_thres, shape_strong_thres);
        if (!was.empty())
          LOGW("[shape] def sets extraction knobs (nf%d T%s w%.2f s%.2f) that differ from the "
               "features it carries (%s). The CACHE runs; the knobs do nothing until "
               "生成特徵點 regenerates. Reported as locate.code=cache_stale.",
               shape_num_features, [&]{ std::string p; for (int t : shape_pyramid_T) p += std::to_string(t) + ","; return p; }().c_str(),
               shape_weak_thres, shape_strong_thres, was.c_str());
        shape_cache_stale = !was.empty();
      }
      LOGI("[shape] self-contained def: %d ROI window(s), crop [%d,%d %dx%d] "
           "origin(%.1f,%.1f) variants=%d -- no template file was read",
           (int)shapeFeatureSet->user_opt_points.size(), ccrop.x, ccrop.y,
           ccrop.width, ccrop.height, corg.x, corg.y, nv);
      return 0;
    }
    // Say so rather than quietly taking the long way: a def that MEANT to be
    // self-contained and is not has a broken payload, and the sidecar it falls
    // back to may not be the picture those windows came from.
    LOGE("[shape] this def carries ROI windows but they did not load -- "
         "falling back to the template file on disk");
  }

  // A CACHE WITH LEVELS BUT NO WINDOWS LOCATES COARSELY, AND SAYS SO.
  //
  // This is the format every def written before the windows existed is in, and
  // -- until the WebUI stopped emitting roi_refine_points:[] -- the format a
  // freshly migrated def came out in too. It used to be refused outside the
  // studio (rc -2, "untrained", sig360 fallback), which meant a def that asked
  // for shape_based ran on a different localizer with a green verdict panel and
  // one string in the report envelope to say so. Decided 2026-09-04: ROI refine
  // is the bonus, not the entry ticket. Load the levels, run the coarse stage,
  // and report coarse_only on every frame.
  //
  // Only when extraction is NOT allowed: the studio's 生成特徵點 must still go
  // the long way and produce the windows, or nothing ever gets better.
  // has_reg and def_mmpp for the same reason as the self-contained path: the
  // origin and the UI lift need them, and the other origin sources need the
  // picture this path exists to do without.
  if (!shape_extract_allowed() && shape_cache_in != NULL && has_reg && def_mmpp > 0 &&
      cJSON_GetObjectItem(shape_cache_in, "roi") == NULL)
  {
    sbm::FeatureSet fsc;
    cv::Rect ccrop; cv::Point2f corg;
    if (shape_cache_load(shape_cache_in, std::string(), fsc, ccrop, corg))
    { sbm::FeatureSet sc; float at = 0; shapeScaledSet.reset(); shape_scaled_at = 0;
      if (shape_scaled_load(shape_cache_in, sc, at)) { shapeScaledSet = std::make_shared<sbm::FeatureSet>(sc); shape_scaled_at = at; } }
    if (!fsc.levels.empty())
    {
      fsc.setOrigin(corg.x, corg.y);
      fsc.setAngleOffset(reg_angle_rad * 180.0f / (float)M_PI);
      shapeFeatureSet = std::make_shared<sbm::FeatureSet>(fsc);
      shape_crop = ccrop;
      shape_origin_in_crop = corg;
      int nv = buildShapeMatcher(1.0f);
      if (nv <= 0) { LOGE("[shape] addModel from a coarse-only cache failed (%d)", nv); return -1; }
      shape_ready = true;
      shape_coarse_only = true;
      {
        const float rs = -sinf(reg_angle_rad), rc = cosf(reg_angle_rad);
        const float rf = reg_flipped ? -1.0f : 1.0f;
        const cv::Point2f org((float)(reg_center_mm.x / def_mmpp),
                              (float)(reg_center_mm.y / def_mmpp));
        liftShapeForUI(*shapeFeatureSet, ccrop, rs, rc, rf, org);
      }
      {
        cJSON *fpj = cJSON_GetObjectItem(shape_cache_in, "fp");
        shape_cache_fp = (fpj != NULL && cJSON_IsString(fpj) && fpj->valuestring != NULL)
                         ? std::string(fpj->valuestring) : std::string("coarse-only");
        shape_cache_stale = !shape_cache_fp_param_mismatch(shape_cache_fp, shape_num_features,
                              shape_pyramid_T, shape_weak_thres, shape_strong_thres).empty();
      }
      // The matcher's ROI stage is gated on templ_image, which this FeatureSet
      // does not have, so the refine is skipped by construction -- not by a
      // flag that could drift out of step with the data.
      LOGW("[shape] COARSE-ONLY: this def's features carry no ROI windows, so "
           "it locates at coarse accuracy (a few px, not sub-pixel). Reported as "
           "locate.code=coarse_only on every frame. Open the SBM studio and press "
           "生成特徵點, then save, to get the windows.");
      return 0;
    }
    LOGW("[shape] coarse-only cache did not load; falling back to the template file on disk");
  }

  std::string png = shapeTemplatePath();
  if (png.empty())
  {
    LOGE("[shape] no template path (set def \"reference_image\" or VISSELE_DEF_PATH)");
    return -1;
  }

  cv::Mat templ = cv::imread(png, cv::IMREAD_GRAYSCALE);
  if (templ.empty()) { LOGE("[shape] cannot read template image: %s", png.c_str()); return -1; }
  // WHICH FILE, EVERY TIME. The core trains from a file on disk, never from the
  // picture the studio is showing, and when those two are not the same image
  // every symptom downstream is misleading. One line, so a log from the line
  // answers "what was it actually looking at" without a second visit.
  {
    cv::Scalar mu, sd;
    cv::meanStdDev(templ, mu, sd);
    LOGI("[shape] template %s (%dx%d, mean=%.1f sd=%.1f)",
         png.c_str(), templ.cols, templ.rows, mu[0], sd[0]);
  }

  // Derive the object mask + centroid via Otsu. The part is the largest
  // connected component that does NOT touch the image border -- the backlit
  // field / cage frame spans the image and touches the border, so it must be
  // excluded (otherwise the frame wins and the origin collapses to the image
  // centre). We try both polarities (part may be bright or dark) and keep the
  // largest interior blob. Its centroid is the registration origin, so the
  // reported pose shares the sig360 silhouette-centroid basis.
  cv::Mat bw;
  cv::threshold(templ, bw, 0, 255, cv::THRESH_BINARY | cv::THRESH_OTSU);
  cv::Mat bwInv; cv::bitwise_not(bw, bwInv);

  auto pickInterior = [](const cv::Mat &m, cv::Mat &o_labels, cv::Mat &o_cents,
                         int &o_best) -> int {
    cv::Mat stats;
    int n = cv::connectedComponentsWithStats(m, o_labels, stats, o_cents, 8, CV_32S);
    int best = -1, bestA = 0;
    for (int c = 1; c < n; c++)
    {
      int x = stats.at<int>(c, cv::CC_STAT_LEFT), y = stats.at<int>(c, cv::CC_STAT_TOP);
      int w = stats.at<int>(c, cv::CC_STAT_WIDTH), h = stats.at<int>(c, cv::CC_STAT_HEIGHT);
      int a = stats.at<int>(c, cv::CC_STAT_AREA);
      if (x <= 0 || y <= 0 || x + w >= m.cols || y + h >= m.rows) continue; // border
      if (a > bestA) { bestA = a; best = c; }
    }
    o_best = best;
    return bestA;
  };

  cv::Mat l1, c1, l2, c2; int b1 = -1, b2 = -1;
  int a1 = pickInterior(bw,    l1, c1, b1);
  int a2 = pickInterior(bwInv, l2, c2, b2);

  cv::Point2f originPx(templ.cols * 0.5f, templ.rows * 0.5f);
  cv::Mat blob;
  int blobArea = 0;
  if (a1 >= a2 && b1 > 0)
  {
    blob = (l1 == b1); blobArea = a1;
    originPx = cv::Point2f((float)c1.at<double>(b1, 0), (float)c1.at<double>(b1, 1));
  }
  else if (b2 > 0)
  {
    blob = (l2 == b2); blobArea = a2;
    originPx = cv::Point2f((float)c2.at<double>(b2, 0), (float)c2.at<double>(b2, 1));
  }
  // Registration origin + angle. Priority: def_image_reg (the registered pose of
  // the part in the saved reference image) > sign360 pt1 (the signature center) >
  // Otsu interior-blob centroid (fallback). The reg angle (and flip) also rotate
  // the silhouette mask and become the reported-angle offset, so matches land in
  // the def's reference frame.
  const char *origin_src = "otsu_blob";
  float reg_sin = 0.0f, reg_cos = 1.0f, reg_flip_f = 1.0f, angle_offset_deg = 0.0f;
  if (has_reg && def_mmpp > 0)
  {
    originPx = cv::Point2f(reg_center_mm.x / def_mmpp, reg_center_mm.y / def_mmpp);
    // The silhouette/ROI mask must overlay the part with -reg, not +reg: the sig360
    // signature frame is +reg-rotated from the part's actual placement (same angle-
    // sign inversion as the match-site convention corr = 2*reg - m.angle). With +reg
    // the mask landed 2*reg off the part, so the full-silhouette path was silently
    // running on the no-mask fallback and any ROI intersected an off-part mask.
    // setAngleOffset below keeps +reg: it offsets the REPORTED match angle (a
    // separate convention); the template orientation is unchanged so the measured
    // pose is unaffected.
    reg_sin = -sinf(reg_angle_rad);
    reg_cos = cosf(reg_angle_rad);
    reg_flip_f = reg_flipped ? -1.0f : 1.0f;
    angle_offset_deg = reg_angle_rad * 180.0f / (float)M_PI;
    origin_src = "def_image_reg";
  }
  else if (has_ref_center && def_mmpp > 0)
  {
    originPx = cv::Point2f(ref_center_mm.x / def_mmpp, ref_center_mm.y / def_mmpp);
    origin_src = "sign360_pt1";
  }

  cv::Mat mask;
  std::string mask_src = "none";

  // Render an object-frame-mm polygon to scene pixels via the SAME template->pixel
  // transform (reg-rotated) the silhouette/loc_roi use, so all regions share one frame.
  auto render_poly_px = [&](const vector<acv_XY> &poly_mm) {
    std::vector<cv::Point> px;
    px.reserve(poly_mm.size());
    for (const acv_XY &q : poly_mm)
    {
      acv_XY p = TemplateDomain_TO_PixDomain(q, reg_sin, reg_cos, reg_flip_f,
                                             acv_XY(originPx.x, originPx.y), def_mmpp);
      px.push_back(cv::Point((int)lround(p.x), (int)lround(p.y)));
    }
    return px;
  };

  // Pure-SBM native mask (highest priority): union(localization_include), dilated ~5px
  // so the boundary gradient sits inside. The sig360 path below is skipped when this
  // fires, so a migrated/fresh def never depends on the signature. Exclude polygons and
  // localization_roi are applied uniformly further down to whatever mask was built.
  if (!loc_incl_mm.empty() && def_mmpp > 0)
  {
    cv::Mat m = cv::Mat::zeros(templ.size(), CV_8U);
    int filled = 0;
    for (const auto &poly : loc_incl_mm)
    {
      std::vector<cv::Point> px = render_poly_px(poly);
      if (px.size() >= 3) { std::vector<std::vector<cv::Point>> ps{px}; cv::fillPoly(m, ps, cv::Scalar(255)); filled++; }
    }
    if (filled > 0)
    {
      cv::dilate(m, m, cv::getStructuringElement(cv::MORPH_ELLIPSE, cv::Size(11, 11)));
      mask = m;
      mask_src = "include";
    }
  }

  // Preferred feature mask: the def's sig360 silhouette. It is the exact part
  // region (so it precisely excludes the cage frame) and is rendered around the
  // origin via the measurement pipeline's own template->pixel transform at
  // identity pose -- so the coordinate frame matches automatically.
  if (mask.empty() && !raw_sig_radius.empty() && def_mmpp > 0)
  {
    std::vector<cv::Point> poly;
    const int N = (int)raw_sig_radius.size();
    poly.reserve(N);
    for (int i = 0; i < N; i++)
    {
      float R  = raw_sig_radius[i].x;   // absolute radius (mm)
      float th = raw_sig_radius[i].y;   // absolute angle (rad)
      if (!(R > 1e-4f)) continue;       // skip empty bins
      acv_XY tp = { R * cosf(th), R * sinf(th) };
      // Rotate/flip by the registered pose so the silhouette overlays the part as
      // it actually sits in the saved image (identity when there is no reg).
      acv_XY px = TemplateDomain_TO_PixDomain(tp, reg_sin, reg_cos, reg_flip_f,
                                              acv_XY(originPx.x, originPx.y), def_mmpp);
      poly.push_back(cv::Point((int)lround(px.x), (int)lround(px.y)));
    }
    if (poly.size() >= 3)
    {
      cv::Mat m = cv::Mat::zeros(templ.size(), CV_8U);
      std::vector<std::vector<cv::Point>> polys{poly};
      cv::fillPoly(m, polys, cv::Scalar(255));
      // Grow by ~5px so the silhouette boundary gradient sits inside the mask.
      cv::dilate(m, m, cv::getStructuringElement(cv::MORPH_ELLIPSE, cv::Size(11, 11)));
      mask = m;
      mask_src = "signature";
    }
  }

  // Fallback: dilate the Otsu interior blob by ~its equivalent radius so it grows
  // over the connected part body while still excluding the far cage frame.
  if (mask.empty() && !blob.empty() && blobArea > 0)
  {
    int r = (int)std::sqrt((double)blobArea / M_PI);
    int k = std::max(5, r);
    cv::Mat kern = cv::getStructuringElement(cv::MORPH_ELLIPSE, cv::Size(2 * k + 1, 2 * k + 1));
    cv::dilate(blob, mask, kern);
    mask_src = "otsu_blob";
  }
  // Diagnostic: draw the sig360 silhouette polygon TWICE -- once at identity (angle
  // 0, green) and once at the reg pose (red) -- so the reg placement can be checked.
  if (getenv("SHAPE_DRAW_SIG") && !raw_sig_radius.empty() && def_mmpp > 0)
  {
    cv::Mat vis; cv::cvtColor(templ, vis, cv::COLOR_GRAY2BGR);
    std::vector<cv::Point> p0, pr, pn;
    for (const acv_XY &s : raw_sig_radius)
    {
      float R = s.x, th = s.y;
      if (!(R > 1e-4f)) continue;
      acv_XY tp = { R * cosf(th), R * sinf(th) };
      acv_XY a0 = TemplateDomain_TO_PixDomain(tp, 0.0f, 1.0f, 1.0f,
                                              acv_XY(originPx.x, originPx.y), def_mmpp);
      acv_XY ar = TemplateDomain_TO_PixDomain(tp, reg_sin, reg_cos, reg_flip_f,
                                              acv_XY(originPx.x, originPx.y), def_mmpp);
      acv_XY an = TemplateDomain_TO_PixDomain(tp, -reg_sin, reg_cos, reg_flip_f,
                                              acv_XY(originPx.x, originPx.y), def_mmpp);  // -reg
      p0.push_back(cv::Point((int)lround(a0.x), (int)lround(a0.y)));
      pr.push_back(cv::Point((int)lround(ar.x), (int)lround(ar.y)));
      pn.push_back(cv::Point((int)lround(an.x), (int)lround(an.y)));
    }
    if (p0.size() >= 3)
    {
      std::vector<std::vector<cv::Point>> g{p0}, r{pr}, n{pn};
      cv::polylines(vis, g, true, cv::Scalar(0, 255, 0), 2);   // green = angle 0 (identity)
      cv::polylines(vis, r, true, cv::Scalar(0, 0, 255), 2);   // red   = +reg pose
      cv::polylines(vis, n, true, cv::Scalar(255, 255, 0), 2); // cyan  = -reg pose
    }
    cv::drawMarker(vis, originPx, cv::Scalar(255, 0, 255), cv::MARKER_CROSS, 40, 3);
    try { cv::imwrite(getenv("SHAPE_DRAW_SIG"), vis);
          fprintf(stderr, "[SHAPE_DRAW_SIG] wrote %s (green=angle0, red=reg, reg_deg=%.2f)\n",
                  getenv("SHAPE_DRAW_SIG"), angle_offset_deg); }
    catch (const cv::Exception &e) { fprintf(stderr, "[SHAPE_DRAW_SIG] failed: %s\n", e.what()); }
  }
  // Restrict the feature mask to the localization ROI (rigid region) if the def
  // provides one. Localizing only on the deformation-invariant part keeps the
  // global pose stable when the rest flexes; the morph handles the deformable
  // features. The ROI polygon is object-frame mm (relative to origin), rendered
  // through the SAME template->pixel transform as the silhouette above.
  if (!loc_roi_mm.empty() && !mask.empty() && def_mmpp > 0)
  {
    std::vector<cv::Point> rpoly = render_poly_px(loc_roi_mm);
    if (rpoly.size() >= 3)
    {
      cv::Mat roiMask = cv::Mat::zeros(mask.size(), CV_8U);
      std::vector<std::vector<cv::Point>> rpolys{rpoly};
      cv::fillPoly(roiMask, rpolys, cv::Scalar(255));
      cv::bitwise_and(mask, roiMask, mask);
      mask_src += "+loc_roi";
    }
  }
  // Subtract the "avoid generation" exclude polygons from whatever mask was built
  // (native include path, signature, or Otsu). Applied uniformly so a def can carve
  // out a logo / moving sub-part / reflective patch regardless of the include source.
  if (!loc_excl_mm.empty() && !mask.empty() && def_mmpp > 0)
  {
    int subtracted = 0;
    for (const auto &poly : loc_excl_mm)
    {
      std::vector<cv::Point> px = render_poly_px(poly);
      if (px.size() >= 3) { std::vector<std::vector<cv::Point>> ps{px}; cv::fillPoly(mask, ps, cv::Scalar(0)); subtracted++; }
    }
    if (subtracted > 0) mask_src += "-exclude";
  }
  if (getenv("SHAPE_DUMP_MASK") && !mask.empty())
  {
    cv::Mat vis; cv::cvtColor(templ, vis, cv::COLOR_GRAY2BGR);
    cv::Mat red = vis.clone();
    red.setTo(cv::Scalar(0, 0, 255), mask);   // red over the feature-extraction region
    cv::addWeighted(vis, 0.5, red, 0.5, 0, vis);
    // Object-frame markers (so the ROI can be authored in object mm): origin (green),
    // +x tip (magenta), +y tip (cyan), and each search point's pt1 with its id.
    auto proj = [&](acv_XY o){ return TemplateDomain_TO_PixDomain(o, reg_sin, reg_cos, reg_flip_f,
                                 acv_XY(originPx.x, originPx.y), def_mmpp); };
    auto P = [&](acv_XY o){ acv_XY p = proj(o); return cv::Point((int)lround(p.x),(int)lround(p.y)); };
    cv::circle(vis, P(acv_XY(0,0)), 5, cv::Scalar(0,200,0), -1);
    cv::line(vis, P(acv_XY(0,0)), P(acv_XY(2,0)), cv::Scalar(255,0,255), 2); cv::putText(vis,"+x",P(acv_XY(2.2f,0)),0,0.6,cv::Scalar(255,0,255),2);
    cv::line(vis, P(acv_XY(0,0)), P(acv_XY(0,2)), cv::Scalar(255,255,0), 2); cv::putText(vis,"+y",P(acv_XY(0,2.2f)),0,0.6,cv::Scalar(255,255,0),2);
    for (auto &sp : searchPointList) {
      acv_XY q = sp.data.anglefollow.position;
      cv::circle(vis, P(q), 4, cv::Scalar(0,140,255), -1);
      cv::putText(vis, std::to_string(sp.id), P(acv_XY(q.x+0.1f,q.y)), 0, 0.5, cv::Scalar(0,140,255), 2);
    }
    try { cv::imwrite(getenv("SHAPE_DUMP_MASK"), vis); fprintf(stderr, "[SHAPE] mask dumped: %s (%s)\n", getenv("SHAPE_DUMP_MASK"), mask_src.c_str()); }
    catch (const cv::Exception &e) { fprintf(stderr, "[SHAPE] mask dump failed: %s\n", e.what()); }
  }
  if (getenv("SHAPE_DBG"))
    fprintf(stderr, "[SHAPE_DBG] train: templ %dx%d origin=(%.1f,%.1f)[%s] areaPos=%d areaInv=%d blobArea=%d mask=%s maskPx=%d\n",
            templ.cols, templ.rows, originPx.x, originPx.y, origin_src, a1, a2, blobArea, mask_src.c_str(),
            mask.empty() ? 0 : cv::countNonZero(mask));

  // Tight-crop the template to the part (mask bbox + margin). The whole-image
  // template rotates about the IMAGE centre, which mis-maps the pose of a part
  // that sits far off-centre (breaks rotation/flip). Cropping puts the part at
  // the template centre so rotation/flip pose recovery is accurate -- and
  // matching/training run on a small ROI instead of the full 5MP frame.
  cv::Mat templ_use = templ;
  cv::Mat mask_use  = mask;
  cv::Point2f origin_use(originPx.x, originPx.y);
  cv::Rect cropRect(0, 0, templ.cols, templ.rows);
  if (!mask.empty())
  {
    cv::Rect bb = cv::boundingRect(mask);
    // Square crop CENTRED ON THE ORIGIN so the template centre == origin. Then the
    // matcher's rotation (about the template centre) is exactly the part's rotation
    // about the registration point -> pose recovery is correct at any angle. The
    // half-size covers the part's farthest extent from the origin so it stays
    // inside the crop at all rotations, plus a margin for the ROI windows.
    float hx = std::max(originPx.x - bb.x, (bb.x + bb.width) - originPx.x);
    float hy = std::max(originPx.y - bb.y, (bb.y + bb.height) - originPx.y);
    int half = (int)std::ceil(std::max(hx, hy)) + std::max(24, (int)(0.15f * std::max(bb.width, bb.height)));
    cv::Rect r((int)originPx.x - half, (int)originPx.y - half, 2 * half, 2 * half);
    r &= cv::Rect(0, 0, templ.cols, templ.rows);
    if (r.width >= 16 && r.height >= 16)
    {
      cropRect = r;
      templ_use = templ(r).clone();
      mask_use  = mask(r).clone();
      origin_use = cv::Point2f(originPx.x - r.x, originPx.y - r.y);
    }
  }
  if (getenv("SHAPE_DBG"))
    fprintf(stderr, "[SHAPE_DBG] crop: [%d,%d %dx%d] origin_in_crop=(%.1f,%.1f)\n",
            cropRect.x, cropRect.y, cropRect.width, cropRect.height, origin_use.x, origin_use.y);

  // Lift a trained feature set into OBJECT-FRAME mm for the studio's
  // 生成特徵點 overlay. Same frame as localization_include: feature pixel
  // (cropped-template coords) -> full-image px (+crop.tl) -> inverse reg
  // transform, using reg_sin (== -sin(reg), the mask convention) so the points
  // land in the exact frame the include polygons were authored in.
  //
  // ONE definition, called from BOTH the cache path and the extraction path.
  // returned early and left it empty -- and the studio's round trip answered
  // "line2Dup features: 0" while the localizer was working perfectly. That was
  // invisible until defs started carrying caches, at which point pressing the
  // button made the existing overlay vanish and nothing replace it.
  // Thin wrapper so the two call sites below read as they always did; the
  // implementation is a member because the self-contained load path needs it
  // too and never reaches this point in the function.
  auto liftForUI = [&](const sbm::FeatureSet &fs, const cv::Rect &crop) {
    liftShapeForUI(fs, crop, reg_sin, reg_cos, reg_flip_f, originPx);
  };

  // THERE IS ONE WAY TO LOAD A TRAINED LOCALISER, and it is above: a def that
  // carries its own pixels. What used to sit here was a second one -- take the
  // feature levels out of the def, then go to disk for the picture -- and the
  // two disagreed in a way nothing reported. That path did not carry
  // refine_points, so a def loaded through it located at coarse accuracy with a
  // high score and a report that read as normal; the accuracy simply was not
  // there. Having two routes to the same object is also what made a dangling
  // `if` above a `return` survive: with one route there is nothing to fall
  // through to.
  //
  // A def in the old format now falls through to extraction, which is refused
  // outside the studio -- see shape_extract_allowed. That is the intended
  // outcome and not a regression to work around: open it in the SBM studio and
  // press generate. The features it produces are the ones that get stored, and
  // storing them completely is the whole point.
  if (shape_force_extract())
    LOGI("[shape] regenerate requested: extracting from the reference image");

  // FROM HERE DOWN IS EXTRACTION, and extraction is an AUTHORING action.
  //
  // Everything above is a cache hit and costs nothing. Below, line2Dup builds
  // the feature set from scratch -- and this function runs at the end of every
  // def PARSE, which is every def load AND every II round trip. A robustness
  // sweep would train once per step, a def switch would train, a CHECK would
  // train, all producing exactly the same features from exactly the same
  // reference image.
  //
  // Worse than the cost: WHEN it happens is invisible. Features generated
  // implicitly are features nobody chose, from whatever the extractor does
  // today, and a def whose behaviour changes because it was re-parsed is a def
  // nobody can reason about. So the only place it may happen is where somebody
  // pressed a button and is looking at the result.
  if (!shape_extract_allowed())
  {
    // Name the two cases apart. "No features" and "features in a format this
    // core no longer loads" send whoever is standing at the machine to
    // different places, and the second one is now the common one.
    const bool legacy = (shape_cache_in != NULL &&
                         cJSON_GetObjectItem(shape_cache_in, "roi") == NULL);
    if (legacy)
      // Reached only when the coarse-only load above was skipped, i.e. the def
      // has a cache but no def_image_reg (or no mmpp) to place it with.
      LOGE("[shape] this def stores feature levels but no ROI windows AND no "
           "def_image_reg, so the cache cannot be placed without the picture. "
           "Open it in the SBM studio, set 定位, press 生成特徵點, then save.");
    else
      LOGE("[shape] this def has no features and implicit extraction is off -- "
           "open the SBM studio and press 生成特徵點, then save. "
           "(escape hatch for recovering a machine without an editing session: "
           "SBM_ALLOW_IMPLICIT_EXTRACT=1)");
    return -2;
  }

  try
  {
    sbm::FeatureSet fset = sbm::extractFeatures(templ_use, mask_use, shape_num_features,
                                                shape_pyramid_T, shape_weak_thres, shape_strong_thres);
    // If the masked region is too sparse to model, retry on the whole crop so
    // we never feed line2Dup a degenerate (crash-prone) template.
    if (fset.numFeatures() < 16)
    {
      LOGW("[shape] masked features=%d too few; retrying without mask", fset.numFeatures());
      fset = sbm::extractFeatures(templ_use, cv::Mat(), shape_num_features,
                                  shape_pyramid_T, shape_weak_thres, shape_strong_thres);
    }
    if (fset.numFeatures() < 16)
    {
      // SAY WHAT WE WERE LOOKING AT.
      //
      // Zero features with the mask REMOVED is not a region problem and not a
      // threshold problem -- it means the picture line2Dup was handed has no
      // edges in it. From the operator's side that is indistinguishable from
      // "the region excluded the part", and the studio's message said exactly
      // that, so the next hour goes into redrawing a region that was never
      // wrong. The one thing that separates the two is what the image looks
      // like, so print it: a template that is blank, or the wrong file, shows
      // up here as a near-zero spread.
      double lo = 0, hi = 0;
      cv::Scalar mu, sd;
      if (!templ_use.empty())
      {
        cv::Mat g1 = templ_use;
        if (g1.channels() != 1) cv::cvtColor(templ_use, g1, cv::COLOR_BGR2GRAY);
        cv::minMaxLoc(g1, &lo, &hi);
        cv::meanStdDev(g1, mu, sd);
      }
      LOGE("[shape] only %d features extractable; aborting shape training. "
           "template %dx%d ch%d  min=%.0f max=%.0f mean=%.1f sd=%.1f  "
           "(weak=%.1f strong=%.1f). sd near 0 means the template file is blank "
           "or is not the picture on screen -- check <recipe>.png / _ref_image_path",
           fset.numFeatures(), templ_use.cols, templ_use.rows, templ_use.channels(),
           lo, hi, mu[0], sd[0], shape_weak_thres, shape_strong_thres);

      // IS IT THE THRESHOLDS? Ask, instead of leaving it to be guessed.
      //
      // A picture with plenty of edges still yields nothing when weak/strong sit
      // above its gradient magnitudes -- a low-contrast part, a dimmer lamp, a
      // shorter exposure. That reads identically to a blank template from the
      // outside, and the two want opposite actions. One extra extraction at a
      // deliberately low threshold separates them, and it costs nothing because
      // we only get here when the training has already failed.
      try
      {
        sbm::FeatureSet probe = sbm::extractFeatures(templ_use, cv::Mat(), shape_num_features,
                                                     shape_pyramid_T, 10.0f, 20.0f);
        if (probe.numFeatures() >= 16)
          LOGE("[shape] ...but weak=10 strong=20 yields %d features on the SAME image: "
               "this is a THRESHOLD problem, not a blank template and not the region. "
               "Lower 邊緣門檻 (weak/strong) in the SBM studio's 參數 and re-generate.",
               probe.numFeatures());
        else
          LOGE("[shape] and even weak=10 strong=20 yields only %d: the image itself "
               "has nothing to extract -- wrong or blank template file.",
               probe.numFeatures());
      }
      catch (const std::exception &e)
      {
        LOGE("[shape] threshold probe failed: %s", e.what());
      }
      return -1;
    }
    fset.setOrigin(origin_use.x, origin_use.y);
    // Report matched angles in the def reference frame: add back the registered
    // orientation of the saved image (0 when there is no def_image_reg).
    fset.setAngleOffset(angle_offset_deg);

    // Explicit user ROI refine points: convert the def's object-frame-mm list to
    // template-center-relative px (inverse of the px_to_obj used for the SF round-trip)
    // and hand them to the matcher, which then uses EXACTLY these (empty => coarse-only,
    // no ROI refine). Absent key (roi_pts_set=false) keeps the legacy auto-selection.
    if (roi_pts_set && def_mmpp > 0)
    {
#ifdef SBM_HAS_USER_OPT_POINTS
      const float tcx = templ_use.cols / 2.0f, tcy = templ_use.rows / 2.0f;
      fset.user_opt_points.clear();
      fset.user_opt_points.reserve(roi_pts_mm.size());
      for (const acv_XY &q : roi_pts_mm)
      {
        acv_XY full = TemplateDomain_TO_PixDomain(q, reg_sin, reg_cos, reg_flip_f,
                                                  acv_XY(originPx.x, originPx.y), def_mmpp);
        fset.user_opt_points.push_back(cv::Point2f(full.x - cropRect.x - tcx,
                                                   full.y - cropRect.y - tcy));
      }
      fset.user_opt_points_set = true;
      LOGI("[shape] using %d explicit ROI refine points (user)", (int)fset.user_opt_points.size());
      dump_roi_tiles("extract", templ_use, cropRect,
                     acv_XY(originPx.x, originPx.y), roi_pts_mm, fset.user_opt_points,
                     reg_sin, reg_cos, reg_flip_f, def_mmpp);

#else
      // The submodule predates user_opt_points (reimplemented in a7e8864);
      // with such a checkout, explicit ROI points fall back to auto-selection.
      LOGW("[shape] this build lacks sbm user_opt_points; explicit ROI refine "
           "points IGNORED (auto-selection used)");
#endif
    }

    shapeFeatureSet = std::make_shared<sbm::FeatureSet>(fset);
    // The down-scaled detector's own features: extract from the template resized
    // by shape_match_scale (INTER_AREA, the same resize the scene gets), so its
    // features are selected and oriented at match resolution. Stored in the cache
    // as "scaled" and used when the live match scale equals this one.
    // EXPERIMENTAL, off unless SBM_STORE_SCALED=1. Measured 2026-09-06 on six
    // regenerated recipes: a small part resized by 0.3 keeps 9-23 features at the
    // coarse level (ok68: 9), every match saturates to 100 and clutter climbs to
    // 0.88; the true pose's coarse rank got WORSE (ok97: 772nd). Only the big
    // parts (MODEL3131 131/66) came out well-populated. Needs a feature floor and
    // probably scale-adjusted thresholds before it can be the default.
    shapeScaledSet.reset(); shape_scaled_at = 0.0f;
    if (getenv("SBM_STORE_SCALED") && shape_match_scale > 0.1f && shape_match_scale < 1.0f)
    {
      cv::Mat t_small, m_small;
      cv::resize(templ_use, t_small, cv::Size(), shape_match_scale, shape_match_scale, cv::INTER_AREA);
      if (!mask_use.empty()) cv::resize(mask_use, m_small, t_small.size(), 0, 0, cv::INTER_NEAREST);
      sbm::FeatureSet sc = sbm::extractFeatures(t_small, m_small, shape_num_features,
                                                shape_pyramid_T, shape_weak_thres, shape_strong_thres);
      if (sc.numFeatures() < 16 && !m_small.empty())
        sc = sbm::extractFeatures(t_small, cv::Mat(), shape_num_features,
                                  shape_pyramid_T, shape_weak_thres, shape_strong_thres);
      if (sc.numFeatures() >= 16)
      {
        shapeScaledSet = std::make_shared<sbm::FeatureSet>(sc);
        shape_scaled_at = shape_match_scale;
        LOGI("[shape] scaled feature set at %.3f: %d / %d features (full-res %d / %d)", shape_match_scale,
             sc.levels.size() > 0 ? (int)sc.levels[0].features.size() : 0,
             sc.levels.size() > 1 ? (int)sc.levels[1].features.size() : 0,
             fset.levels.size() > 0 ? (int)fset.levels[0].features.size() : 0,
             fset.levels.size() > 1 ? (int)fset.levels[1].features.size() : 0);
      }
    }
    // Remember what produced this set so it can be written into the def.
    shape_crop = cropRect;
    shape_origin_in_crop = origin_use;
    shape_cache_fp = shape_cache_fingerprint(templ, shape_num_features, shape_pyramid_T,
                                             shape_weak_thres, shape_strong_thres,
                                             roi_pts_mm, roi_pts_set, angle_offset_deg);

    // Build the matcher at teach pixel scale (1.0). FeatureMatching_shape rescales it
    // to def_mmpp/current_mmpp on the first frame for cross-magnification portability.
    int nv = buildShapeMatcher(1.0f);
    if (nv <= 0) { LOGE("[shape] addModel failed (%d)", nv); return -1; }

    shape_ready = true;

    // Same lift as the cache path -- see liftForUI above for why it is one
    // definition and not two.
    liftForUI(*shapeFeatureSet, cropRect);

    // Diagnostic: dump the object-frame-mm feature geometry to JSON for validation
    // (the data the "生成特徵點" WS round-trip will return). SHAPE_DUMP_FEAT=<path>.
    if (const char *fp_path = getenv("SHAPE_DUMP_FEAT"))
    {
      std::string j = "{\"features\":[";
      for (size_t i = 0; i < shape_feat_mm.size(); i++)
        j += (i ? "," : "") + std::string("{\"x\":") + std::to_string(shape_feat_mm[i].x) +
             ",\"y\":" + std::to_string(shape_feat_mm[i].y) + "}";
      j += "],\"roi\":[";
      for (size_t i = 0; i < shape_roi_mm.size(); i++)
        j += (i ? "," : "") + std::string("{\"x\":") + std::to_string(shape_roi_mm[i].x) +
             ",\"y\":" + std::to_string(shape_roi_mm[i].y) + "}";
      j += "]}";
      FILE *f = fopen(fp_path, "wb");
      if (f) { fwrite(j.data(), 1, j.size(), f); fclose(f);
               fprintf(stderr, "[SHAPE_DUMP_FEAT] wrote %s (%d feat, %d roi)\n",
                       fp_path, (int)shape_feat_mm.size(), (int)shape_roi_mm.size()); }
    }

    // Optional: render the ROI refine sample points (+ their search windows), the
    // signature silhouette mask, and the origin onto the template for inspection.
    //   SHAPE_DRAW_ROI=1 -> writes "<base>_roi.png" next to the template.
    if (getenv("SHAPE_DRAW_ROI"))
    {
      cv::Mat vis;                                  // drawn on the cropped template
      cv::cvtColor(templ_use, vis, cv::COLOR_GRAY2BGR);
      // silhouette mask outline (the part region the features were extracted from)
      if (!mask_use.empty())
      {
        std::vector<std::vector<cv::Point>> cts;
        cv::findContours(mask_use, cts, cv::RETR_EXTERNAL, cv::CHAIN_APPROX_SIMPLE);
        cv::drawContours(vis, cts, -1, cv::Scalar(255, 128, 0), 2);
      }
      const float tcx = templ_use.cols / 2.0f, tcy = templ_use.rows / 2.0f;
      // linemod (line2Dup) gradient features, finest pyramid level: pixel = f.{x,y}+tl
      if (!shapeFeatureSet->levels.empty())
      {
        auto &lv = shapeFeatureSet->levels[0];
        for (auto &f : lv.features)
          cv::circle(vis, cv::Point(f.x + lv.tl_x, f.y + lv.tl_y), 2, cv::Scalar(255, 255, 0), -1); // cyan
      }
      std::vector<cv::Point2f> rpts = shapeFeatureSet->selectOptimizedPoints(8);
      for (size_t i = 0; i < rpts.size(); i++)
      {
        cv::Point2f p(rpts[i].x + tcx, rpts[i].y + tcy);   // template-center relative -> pixel
        cv::rectangle(vis, cv::Rect((int)p.x - 15, (int)p.y - 15, 30, 30), cv::Scalar(0, 255, 0), 1); // roi_half window
        cv::circle(vis, p, 6, cv::Scalar(0, 0, 255), -1);
        cv::putText(vis, std::to_string((int)i), p + cv::Point2f(16, -10),
                    cv::FONT_HERSHEY_SIMPLEX, 1.2, cv::Scalar(0, 255, 255), 3);
      }
      cv::drawMarker(vis, origin_use, cv::Scalar(255, 0, 255),
                     cv::MARKER_CROSS, 40, 3);   // registration origin
      // Optional: de-rotate by the reg angle so the part is shown in the def
      // (canonical/upright) frame -- the orientation the matcher canonicalizes to
      // and the frame the ROI was authored in.
      if (getenv("SHAPE_DRAW_DEROT") && angle_offset_deg != 0.0f)
      {
        cv::Mat R = cv::getRotationMatrix2D(origin_use, -angle_offset_deg, 1.0);
        cv::warpAffine(vis, vis, R, vis.size(), cv::INTER_LINEAR, cv::BORDER_REPLICATE);
      }
      size_t dot = png.find_last_of('.');
      std::string outp = (dot == std::string::npos ? png : png.substr(0, dot)) + "_roi.png";
      cv::imwrite(outp, vis);
      fprintf(stderr, "[SHAPE_DRAW_ROI] wrote %s (%d roi points)%s\n", outp.c_str(), (int)rpts.size(),
              getenv("SHAPE_DRAW_DEROT") ? " [de-rotated to def frame]" : "");
    }

    LOGI("[shape] trained from %s origin(%.1f,%.1f) variants=%d min_score=%.1f",
         png.c_str(), originPx.x, originPx.y, nv, shape_min_score);
    return 0;
  }
  catch (const std::exception &e)
  {
    LOGE("[shape] training exception: %s", e.what());
    return -1;
  }
}

int FeatureManager_sig360_circle_line::buildShapeMatcher(float scale)
{
  if (!shapeFeatureSet) return -1;

  sbm::MatchConfig mc;
  mc.min_score        = shape_min_score;
  mc.nms_angle        = shape_nms_angle;
  mc.refine           = sbm::RefineMode::ROI;
  if (const char *rm = getenv("SHAPE_REFINE")) {   // diagnostic override
    if (strcmp(rm, "none") == 0) mc.refine = sbm::RefineMode::None;
    else if (strcmp(rm, "icp") == 0) mc.refine = sbm::RefineMode::ICP;
    else if (strcmp(rm, "icp_ls") == 0) mc.refine = sbm::RefineMode::ICP_Subpixel;  // all-points; pair with SBM_ICP_ROBUST=1 SBM_ICP_WEIGHT_DIR=1
  }
  mc.T_levels         = shape_pyramid_T;
  mc.weak_threshold   = shape_weak_thres;
  mc.strong_threshold = shape_strong_thres;
  mc.blur_kernel_size = shape_blur;
  mc.roi_search_half  = shape_roi_search;
  mc.roi_prescale     = shape_roi_prescale;
  if (shape_roi_spacing != 0.0f) mc.roi_min_spacing = shape_roi_spacing;   // def opt-in; else the (off) default
  // Refine robustness (noise reject), match-time so they work on frozen defs with no
  // re-migration: weight each constraint by its point's self-match distinctiveness
  // (lock_major/minor), and drop a match scoring far below the point's score_floor
  // (a gross wrong-edge/mirror lock). Env for evaluation now; def fields once swept.
  if (getenv("SBM_WEIGHT_BY_LOCK"))  mc.roi_weight_by_distinct = atoi(getenv("SBM_WEIGHT_BY_LOCK")) != 0;
  if (getenv("SBM_REJECT_LOW_SCORE")) mc.roi_reject_low_score  = atoi(getenv("SBM_REJECT_LOW_SCORE")) != 0;
  if (getenv("SBM_REJECT_PCT"))       mc.roi_reject_pct        = (float)atof(getenv("SBM_REJECT_PCT"));
  if (getenv("SHAPE_DBG"))
    fprintf(stderr, "[SHAPE_DBG] matcher knobs: step %.2f scale %.3f roi_search %d roi_prescale %.2f nf %d roi_spacing %.2f\n",
            shape_angle_step_deg, shape_match_scale, shape_roi_search, shape_roi_prescale, shape_num_features, mc.roi_min_spacing);

  // Coarse downscale, carried across magnifications instead of written per def.
  //
  // `scale` here is the model rescale def_mmpp/current_mmpp, so the live model
  // is `scale` times its taught pixel size. The coarse stage then sees a
  // template of  W_def * scale * match_scale  pixels. Holding THAT constant at
  // what the def was taught and validated with (W_def * shape_match_scale) is
  // the whole point, and it gives
  //
  //     match_scale_eff = shape_match_scale / scale
  //                     = shape_match_scale * (current_mmpp / def_mmpp)
  //
  // Note the ratio is CURRENT over DEF, not the other way round: a machine with
  // a coarser pixel (bigger mmpp) shows the part in FEWER pixels, so it must
  // downscale LESS, not more. Multiplying by def/current instead turns exactly
  // the case that needs the most resolution into the one that gets the least.
  //
  // At the teach machine scale == 1 and this is a no-op, so an existing def
  // behaves precisely as before.
  //
  // Clamped into the matcher's active band (0.1, 1.0):
  //   * >= 1.0 -> 1.0, i.e. off. The part is too small in pixels to downscale;
  //     full resolution is the safe answer, just slower.
  //   * <= 0.1 -> 0.15. Below the band the matcher silently stops downscaling
  //     altogether, which is the opposite of what a def asking for 0.05 wants.
  //     Clamping UP only makes the coarse template larger than validated --
  //     slower, never blinder.
  float ms_eff = shape_match_scale;
  if (scale > 0.0f && std::isfinite(scale)) ms_eff = shape_match_scale / scale;
  if (ms_eff >= 1.0f)      ms_eff = 1.0f;
  else if (ms_eff <= 0.1f) ms_eff = 0.15f;
  if (fabsf(ms_eff - shape_match_scale) > 1e-3f)
    LOGI("[shape] match_scale %.4f -> %.4f for model scale %.4f "
         "(def_mmpp %.6f); coarse template stays at its taught pixel size",
         shape_match_scale, ms_eff, scale, def_mmpp);
  mc.match_scale      = ms_eff;   // <1 = downscaled coarse match (ROI refine keeps accuracy)
  auto m = std::make_shared<sbm::ShapeMatcher>(mc);

  sbm::ModelConfig modc;
  modc.angle.start = 0; modc.angle.end = 360; modc.angle.step = shape_angle_step_deg;
  // THE DEF'S ANGLE MARGIN APPLIES HERE TOO. It used to be sig360-only, and the
  // shape search was always the full circle. On 10333 CON-LT14BH2051-01 the
  // coarse silhouette repeats every 15 deg, and 6 of 20 perturbed frames came
  // back +15 deg off at similarity 0.99 (2026-09-04). A machine knows how its
  // parts arrive; a margin under 180 deg is that knowledge, and it now bounds
  // the raw template rotation the same way it bounds the signature search.
  // The raw angle is what the matcher reports before angle_offset is added
  // back (user_angle = raw + angle_offset), so the window is shifted by it.
  if (matching_angle_margin > 0 && matching_angle_margin < (float)M_PI - 1e-4f)
  {
    const float reg_off = shapeFeatureSet ? shapeFeatureSet->angle_offset : 0.0f;
    const float off_deg = matching_angle_offset * 180.0f / (float)M_PI - reg_off;
    const float mg_deg  = matching_angle_margin * 180.0f / (float)M_PI;
    modc.angle.start = off_deg - mg_deg;
    modc.angle.end   = off_deg + mg_deg;
    LOGI("[shape] angle search bounded by def margin: raw %.1f..%.1f deg "
         "(offset %.1f, margin %.1f, reg offset %.2f)",
         modc.angle.start, modc.angle.end,
         matching_angle_offset * 180.0f / (float)M_PI, mg_deg, reg_off);
  }
  // Diagnostic override: SHAPE_ANG_RANGE="start,end" (raw template-rotation deg) to
  // test a constrained angle search before wiring it to the def margin.
  if (const char *ar = getenv("SHAPE_ANG_RANGE")) {
    float s, e; if (sscanf(ar, "%f,%f", &s, &e) == 2) { modc.angle.start = s; modc.angle.end = e; }
  }
  modc.flip = (matching_face == 0);   // match both faces when face==both
  // Pre-scale the model variants (magnification portability). 1.0 = teach scale.
  modc.scale.min = scale; modc.scale.max = scale; modc.scale.step = 1.0f;

  // SBM_NO_SCALED_SET=1: ignore a stored scaled set (A/B against coordinate scaling).
  const sbm::FeatureSet *scaledUse = NULL;
  if (shapeScaledSet && !getenv("SBM_NO_SCALED_SET"))
  {
    if (fabsf(shape_scaled_at - ms_eff) < 1e-3f) scaledUse = shapeScaledSet.get();
    else LOGW("[shape] stored scaled features are at %.3f but the live match scale is %.3f; "
              "coordinate-scaling the full-res set instead (regenerate to refresh)", shape_scaled_at, ms_eff);
  }
  int nv = m->addModel("def", *shapeFeatureSet, modc, scaledUse);
  if (nv <= 0) return nv;
  shapeMatcher      = m;
  shape_built_scale = scale;
  return nv;
}

bool FeatureManager_sig360_circle_line::ensureShapeScale(float current_mmpp)
{
  // Without both mmpp values we cannot normalize magnification -- keep the matcher
  // at whatever scale it was last built for (teach scale on the first frame).
  if (def_mmpp <= 0.0f || current_mmpp <= 0.0f) return true;
  // Template (built at def_mmpp) must be scaled to the live pixel size: the part
  // spans S/def_mmpp px in the template and S/current_mmpp px in the scene, so the
  // model variants scale by def_mmpp/current_mmpp.
  float want = def_mmpp / current_mmpp;
  if (fabsf(want - shape_built_scale) < 1e-3f) return true;   // already built for this mmpp
  // A rescale outside this band is not a magnification difference, it is bad
  // calibration data. Rebuilding anyway rounds the model size to integers and
  // can collapse it to nothing while still reporting variants>=1, i.e. a silent
  // wrong answer. Refuse loudly instead and keep the scale we have.
  if (!std::isfinite(want) || want < 0.2f || want > 5.0f)
  {
    LOGE("[shape] rescale refused: scale=%.4f out of [0.2,5] (def_mmpp=%.6f cur_mmpp=%.6f)",
         want, def_mmpp, current_mmpp);
    return false;
  }

  int nv = buildShapeMatcher(want);
  if (nv <= 0) { LOGE("[shape] rescale failed (%d) scale=%.4f", nv, want); return false; }
  if (shape_lite_want && !lite_templ.empty()) buildLiteLocator(want);
  LOGI("[shape] rescaled model to %.4f (def_mmpp=%.6f cur_mmpp=%.6f) variants=%d",
       want, def_mmpp, current_mmpp, nv);
  return true;
}

cJSON *FeatureManager_sig360_circle_line::getShapeFeaturePointsJson()
{
  if (!shape_ready) return NULL;
  cJSON *root = cJSON_CreateObject();
  cJSON *feats = cJSON_AddArrayToObject(root, "features");
  for (const acv_XY &p : shape_feat_mm)
  {
    cJSON *o = cJSON_CreateObject();
    cJSON_AddNumberToObject(o, "x", p.x);
    cJSON_AddNumberToObject(o, "y", p.y);
    cJSON_AddItemToArray(feats, o);
  }
  // The cache the UI should persist into the def. Emitted from the live feature
  // set, so what gets saved is exactly what just ran.
  if (shapeFeatureSet && !shape_cache_fp.empty())
    cJSON_AddItemToObject(root, "shape_cache",
      shape_cache_serialise(*shapeFeatureSet, shape_crop, shape_origin_in_crop, shape_cache_fp,
                            shapeScaledSet.get(), shape_scaled_at));

  cJSON *rois = cJSON_AddArrayToObject(root, "roi");
  for (const acv_XY &p : shape_roi_mm)
  {
    cJSON *o = cJSON_CreateObject();
    cJSON_AddNumberToObject(o, "x", p.x);
    cJSON_AddNumberToObject(o, "y", p.y);
    cJSON_AddItemToArray(rois, o);
  }
  return root;
}

int FeatureManager_sig360_circle_line::FeatureMatching_shape()
{
  // Debug toggle read once (process-wide), so the per-frame path costs nothing
  // when off -- no getenv in the hot loop.
  static const bool dbg = (getenv("SHAPE_DBG") != nullptr);
  // Test hook: add a deliberate offset (deg) to the located angle, to check how
  // well the anchor-warp re-registers and keeps measurements stable (env INSP_ANG_OFFSET).
  static const double angOffDeg = getenv("INSP_ANG_OFFSET") ? atof(getenv("INSP_ANG_OFFSET")) : 0.0;

  report.bacpac = bacpac;
  reports.resize(0);
  if (!shapeMatcher || originalImage_cv.empty()) return -1;

  cv::Mat scene;
  // Phase timing, in the four pieces that would be acted on differently:
  // `prep` is pixel shuffling, `sbm` is the shape matcher, `morph` is the
  // anchor re-location iteration, `measure` is the caliper/judge tree. Nesting
  // is deliberate -- morph and measure are per-object and sum over the loop.
  mephase::Timer _ph_prep("prep");
  // The full frame, still interleaved. Channel 0 is pulled out AFTER the
  // station crop is known, not here.
  //
  // Doing it here cost 5.1 ms of the 14.6 ms inspection -- 35% -- measured on
  // test1: an extractChannel over 2448x2048 followed by a clone of the crop,
  // to hand line2Dup a window that is a few hundred px on a side. 99% of those
  // pixels were converted and thrown away. It is pure memory traffic; there is
  // no arithmetic in it to optimise, only work not to do.
  //
  // Nothing downstream sees a difference: the crop rect is computed against
  // the frame's dimensions, which extractChannel never changed, and the
  // extract-then-crop and crop-then-extract results are the same pixels.
  cv::Mat srcFull = originalImage_cv;

  // Magnification portability: rescale the model to the live mmpp before matching so
  // a def teach-ed on one camera locates correctly on a different-magnification one
  // (no-op when mmpp matches the teach scale; cached so a fixed camera pays once).
  if (!ensureShapeScale(bacpac->sampler->mmpP_ideal())) return -1;

  // ---- station crop: the inspection region IS what the locator can see ------
  //
  // The scene handed to line2Dup is EXACTLY the inspection region. No pad.
  //
  // That is a behaviour contract, not an optimisation. A template can only be
  // placed where it fits inside the scene it was given, so a part is located
  // if and only if it is WHOLLY INSIDE the region -- which is what
  // machine_setting.json's `fit: "contain"` has always claimed and what this
  // path never actually did (the keep test below degrades to a CENTRE test,
  // because sbm::MatchResult carries a pose and no extent).
  //
  // It used to pad by half the model diagonal so that anything whose centre
  // was inside was still fully visible, which made the crop provably
  // result-neutral. That guarantee cost nearly all of the saving: measured
  // 2026-08-20 on a 280x262 region the pad was 218 px, the crop came out
  // 716x528 of an 816x528 scene, and 12% was the entire speedup while the
  // inspection engine was the bottleneck stalling the line -- reports landing
  // ~330 ms after their frame, the queue pinned at 9/10, and the device
  // halting on INSP_RESULT_MATCHES_NO_OBJECT because verdicts arrived after
  // their object had passed SWITCH. The region is now the boundary itself.
  //
  // CONSEQUENCE, and it is not subtle: THE REGION MUST BE LARGER THAN THE
  // TEMPLATE or nothing is ever found. The template is a square crop centred
  // on the origin, sized to the part's farthest extent from it plus a margin
  // (trainShapeMatcher), so it is always comfortably bigger than the part
  // itself -- sizing the region to the part is not enough. The warning below
  // says so with both numbers, because the symptom (every part NA, no error
  // raised anywhere) looks nothing like the cause.
  //
  // Scene px = full-sensor px - camera ROI origin; the region is full-sensor.
  // INSP_SHAPE_NOCROP=1 restores full-frame matching with the old result-side
  // filter, so the two can be A/B'd on the same machine and def. Same idiom as
  // INSP_AREA_BYPASS / INSP_SKIP_INSPECTION: read once, dies with the process.
  static const bool shapeNoCrop = []{
    const char *e = getenv("INSP_SHAPE_NOCROP");
    const bool v = e && atoi(e) != 0;
    if (v) LOGW("INSP_SHAPE_NOCROP=1 -- shape locator searches the whole frame; "
                "the station is applied to results instead");
    return v;
  }();

  cv::Point sceneCropOff(0, 0);
  if (bacpac && bacpac->hasInspRegion() && !shapeNoCrop)
  {
    acv_XY sOff = bacpac->sampler ? bacpac->sampler->getOriginOffset() : acv_XY{0.f, 0.f};
    cv::Rect want((int)std::floor(bacpac->insp_region_x - sOff.x),
                  (int)std::floor(bacpac->insp_region_y - sOff.y),
                  (int)std::ceil(bacpac->insp_region_w),
                  (int)std::ceil(bacpac->insp_region_h));
    cv::Rect crop = want & cv::Rect(0, 0, srcFull.cols, srcFull.rows);
    // Is the region big enough to hold the part AT EVERY ANGLE?
    //
    // The footprint that has to fit is the level-0 FEATURE bounding box, not
    // templ_width/height -- the template image is a square crop centred on the
    // origin with a training margin, and warning against that would fire on
    // regions that are in fact fine. Rotating that bbox sweeps a square of its
    // own diagonal, so one number covers all 360 degrees.
    //
    // Getting this wrong is silent in the worst way: line2Dup does not report
    // "your window is too small", it just returns nothing, and only for the
    // angles that do not fit -- so the machine judges some parts and drops the
    // rest with no error raised anywhere. Print the size that would fix it.
    if (shapeFeatureSet && !shapeFeatureSet->levels.empty() &&
        crop.width > 0 && crop.height > 0)
    {
      const double s = (shape_built_scale > 0.f) ? (double)shape_built_scale : 1.0;
      const double fw = (double)shapeFeatureSet->levels[0].width;
      const double fh = (double)shapeFeatureSet->levels[0].height;
      const int need = (int)std::ceil(std::sqrt(fw * fw + fh * fh) * s);
      // Two different questions, and conflating them is what made the first
      // version of this misleading.
      //
      // (a) CAN the template be placed at all? It fits at angle 0 if the part's
      //     bbox fits, or at 90 if the swapped bbox does; every angle between
      //     is larger in both dimensions than one of those two, so failing both
      //     means NO rotation fits and the answer is empty for reasons that
      //     have nothing to do with what is in the frame. That is the only case
      //     the operator can be TOLD the box is too small, and it is the only
      //     case this raises INSP_REGION_TOO_SMALL for.
      //
      // (b) Does it fit at EVERY angle? Needs the rotation sweep (the bbox
      //     diagonal). Falling short only costs coverage at some angles -- the
      //     part is still found whenever it happens to lie at a fitting one, so
      //     a miss here is NOT evidence the box is the problem. It stays a log
      //     line and never reaches the UI, because "no part present" and "wrong
      //     angle for this box" look identical from a single empty result and
      //     blaming the box for both is what sends people to redraw a box that
      //     was fine.
      // Measured against the box the OPERATOR DREW (want), not the clipped crop.
      //
      // `crop` is want ∩ frame, so a perfectly good box dragged to the edge of
      // the image comes back short through no fault of its size -- and telling
      // someone their box is too small when they can see it is not is worse
      // than saying nothing. Moving the box off the part is exactly how you end
      // up there, which is how this was found. Clipping gets its own line
      // below; only a box that is genuinely too small raises the error.
      const int fwp = (int)std::ceil(fw * s), fhp = (int)std::ceil(fh * s);
      const bool fits_somewhere = (fwp <= want.width && fhp <= want.height) ||
                                  (fhp <= want.width && fwp <= want.height);
      if (crop.width < want.width || crop.height < want.height)
        LOGI_EVERY_N(100, "[shape] inspection region %dx%d is clipped by the frame "
                     "to %dx%d -- only the visible part is searched. Not an error "
                     "and NOT the box's size (1 line in 100)",
                     want.width, want.height, crop.width, crop.height);
      if (!fits_somewhere)
      {
        report.data.sig360_circle_line.error =
            FeatureReport_ERROR::INSP_REGION_TOO_SMALL;
        LOGW_EVERY_N(100, "[shape] inspection region %dx%d cannot hold the part "
                     "(%dx%d px) at ANY angle -- nothing can be found here. NA "
                     "raised (INSP_REGION_TOO_SMALL); enlarge inspection_region "
                     "to at least %dx%d px (1 line in 100)",
                     want.width, want.height, fwp, fhp, need, need);
        return 0;
      }
      if (crop.width < need || crop.height < need)
        LOGI_EVERY_N(100, "[shape] inspection region %dx%d is under the part's "
                     "rotation sweep %dx%d: it can be found at some angles but "
                     "not all. NOT reported as an error -- an empty result here "
                     "may simply be an absent part (1 line in 100)",
                     crop.width, crop.height, need, need);
    }
    if (crop.width > 0 && crop.height > 0 &&
        (crop.width < srcFull.cols || crop.height < srcFull.rows))
    {
      LOGI_EVERY_N(100, "[shape] station crop %dx%d at (%d,%d) no pad (scene was %dx%d)",
                   crop.width, crop.height, crop.x, crop.y, srcFull.cols, srcFull.rows);
      srcFull = srcFull(crop);         // a view; the copy happens in the extract below
      sceneCropOff = crop.tl();
    }
  }

  // Channel pull, on the region and not the frame. Source is BGR-replicated
  // grayscale (B=G=R), so channel 0 is the image -- much cheaper than a
  // weighted cvtColor. extractChannel writes a fresh continuous buffer, which
  // is also what line2Dup requires, so the crop's clone() is subsumed here
  // rather than being a second pass over the same pixels.
  if (srcFull.channels() == 1) scene = srcFull;
  else cv::extractChannel(srcFull, scene, 0);
  if (!scene.isContinuous()) scene = scene.clone();

  // Scene downscaling for speed is the def's shape_match_scale (handled inside
  // ShapeMatcher); ROI refine restores full-res accuracy.
  std::vector<sbm::MatchResult> ms;
  _ph_prep.stop();            // prep ends here; the matcher is its own phase
  {
    ME_PHASE("sbm");
    try
    {
      if (liteLocator)
      {
        std::vector<LiteLocator::Pose> ps; std::string err;
        if (!liteLocator->locate(scene, ps, err)) throw std::runtime_error("sbm-lite: " + err);
        const float off = reg_angle_rad * 180.0f / (float)M_PI;   // the matcher's angle_offset
        for (size_t i = 0; i < ps.size(); i++)
        {
          if (ps[i].score < shape_min_score) continue;
          sbm::MatchResult r;
          r.model_name = "def"; r.x = ps[i].x; r.y = ps[i].y;
          r.angle = ps[i].flip ? off - ps[i].deg : off + ps[i].deg;
          r.scale = shape_built_scale; r.flipped = ps[i].flip; r.score = ps[i].score;
          r.group = (int)i;
          r.refine_npts = ps[i].npts; r.refine_ninliers = ps[i].ninliers; r.refine_residual = ps[i].residual;
          ms.push_back(r);
        }
      }
      else ms = shapeMatcher->match(scene);
    }
    catch (const std::exception &e)
    {
      // Surface it: a thrown match used to come back as "0 objects, error 0", which hid a
      // padding bug for every non-{4,8} pyramid. locate.code is the field for "why there is
      // no object", so the UI and the tools can tell a crash from an empty scene.
      LOGE("[shape] match exception: %s", e.what());
      auto &L = report.data.sig360_circle_line.locate;
      snprintf(L.code, sizeof(L.code), "match_except");
      snprintf(L.reason, sizeof(L.reason), "shape matcher threw: %.200s", e.what());
      return -1;
    }
  }

  // Lift crop-local poses back to scene px immediately, so every consumer below
  // -- the station test, the measurement, the report -- sees exactly the values
  // it saw before this crop existed. Nothing downstream knows the crop happened.
  if (sceneCropOff.x || sceneCropOff.y)
    for (size_t _i = 0; _i < ms.size(); _i++)
    { ms[_i].x += sceneCropOff.x; ms[_i].y += sceneCropOff.y; }
  { static unsigned _lc = 0; if ((_lc++ % 100) == 0)
      LOGI("[shape] matches=%d (1 line in 100)", (int)ms.size()); }
  if (dbg)
  {
    fprintf(stderr, "[SHAPE_DBG] scene %dx%d matches=%d mmpp=%.6f\n",
            scene.cols, scene.rows, (int)ms.size(), bacpac->sampler->mmpP_ideal());
    for (int z = 0; z < (int)ms.size() && z < 5; z++)
      fprintf(stderr, "[SHAPE_DBG]  m[%d] x=%.2f y=%.2f ang=%.3f scale=%.3f flip=%d score=%.1f\n",
              z, ms[z].x, ms[z].y, ms[z].angle, ms[z].scale, (int)ms[z].flipped, ms[z].score);
  }
  if (ms.empty())
  {
    // The shape matcher applies its own score floor internally, so an empty
    // result means "nothing scored high enough" -- and there is no per-candidate
    // number to report, because no candidate survived to be one. Say WHICH of
    // the two nothings this is, since the fixes differ: no candidate at all
    // points at training, framing or scale, not at a threshold.
    auto &L = report.data.sig360_circle_line.locate;
    L.best = NAN; L.thres = NAN; L.candidates = 0;
    snprintf(L.code, sizeof(L.code), "no_candidate");
    snprintf(L.reason, sizeof(L.reason), "shape matcher returned no candidate");
    return 0;
  }
  report.data.sig360_circle_line.locate.candidates = (int)ms.size();

  float mmpp = bacpac->sampler->mmpP_ideal();

  // Grow the per-instance report pool (mirrors the CCL path's allocation).
  int want = (int)ms.size();
  if ((int)reportDataPool.size() < want)
  {
    int oriSize = reportDataPool.size();
    reportDataPool.resize(want);
    for (int i = oriSize; i < (int)reportDataPool.size(); i++)
    {
      reportDataPool[i].detectedCircles     = new vector<FeatureReport_circleReport>(0);
      reportDataPool[i].detectedLines       = new vector<FeatureReport_lineReport>(0);
      reportDataPool[i].detectedAuxPoints   = new vector<FeatureReport_auxPointReport>(0);
      reportDataPool[i].detectedSearchPoints= new vector<FeatureReport_searchPointReport>(0);
      reportDataPool[i].detectedObjDetects  = new vector<FeatureReport_objDetectReport>(0);
      reportDataPool[i].judgeReports        = new vector<FeatureReport_judgeReport>(0);
    }
  }

  // Calipers measure on the full-res original (same source sig360's eT uses).
  p_cropImg_cv = originalImage_cv;
  cropOffset.x = 0; cropOffset.y = 0;
  // ONE OBJECT, SEVERAL POSES, THE FIRST THAT PASSES ITS ORIENTATION TEST.
  //
  // The matcher tags alternate poses of one location with the same `group`
  // (best coarse score first). The sig360 path has always retried the next
  // candidate when an orientation-essential judge fails; this path dropped the
  // object instead -- measured 2026-09-05 on a 180-deg-symmetric spring: one
  // pose, one failed judge, zero objects. Now a group is measured in order and
  // the first pose that passes is the object; later members of a group that
  // already produced one are skipped, so a part is never reported twice.
  std::set<int> group_done;
  for (int mi = 0; mi < (int)ms.size(); mi++)
  {
    sbm::MatchResult &m = ms[mi];
    if (m.group >= 0 && group_done.count(m.group)) continue;

    // Inspection region (the station). No longer the mechanism, and since the
    // crop has no pad, no longer doing much either: the scene IS the region, so
    // a returned pose is inside it by construction. Kept because it is the one
    // place the boundary rule is stated in code, it costs a comparison per
    // candidate, and it is still load-bearing under INSP_SHAPE_NOCROP=1.
    //
    // m.x/m.y are full-res scene px (crop offset already added back), so only
    // the camera's hardware ROI has to be added to reach full-sensor px.
    if (bacpac && bacpac->hasInspRegion())
    {
      acv_XY sOff = bacpac->sampler ? bacpac->sampler->getOriginOffset() : acv_XY{0.f, 0.f};
      // have_extent=false: sbm::MatchResult carries a pose (x,y,angle,scale) and
      // no size, so there is no bounding box to contain. The test degrades to
      // the centre rule rather than inventing a radius from the template.
      if (!bacpac->objInInspRegion(m.x + sOff.x, m.y + sOff.y, 0,0,0,0, false))
      {
        report.data.sig360_circle_line.region_dropped++;
        // 1-in-100, same idiom as the match count above. A part that sits
        // outside the station is not an event, it is the steady state of a
        // plate carrying more than one item past the camera: on the bench this
        // single line was 23% of everything the core logged while inspecting.
        // The number that matters is not lost -- region_dropped travels in the
        // report and is per-frame exact.
        { static unsigned _rc = 0; if ((_rc++ % 100) == 0)
            LOGI("insp_region: shape match %d at (%.1f,%.1f) outside the station "
                 "(centre test -- the shape locator reports no extent) -- dropped"
                 " (1 line in 100; exact count in report.region_dropped)",
                 mi, m.x + sOff.x, m.y + sOff.y); }
        continue;
      }
    }

    FeatureReport_sig360_circle_line_single singleReport =
        {
            .detectedCircles      = reportDataPool[reports.size()].detectedCircles,
            .detectedLines        = reportDataPool[reports.size()].detectedLines,
            .detectedAuxPoints    = reportDataPool[reports.size()].detectedAuxPoints,
            .detectedSearchPoints = reportDataPool[reports.size()].detectedSearchPoints,
            .detectedObjDetects   = reportDataPool[reports.size()].detectedObjDetects,
            .judgeReports         = reportDataPool[reports.size()].judgeReports,
            .LTBound = acv_XY(0, 0),
            .RBBound = acv_XY(0, 0),
            .Center  = acv_XY(m.x, m.y),   // origin point in scene px (full-res)
            .area = 0,
            .pix_area = 0,
            .labeling_idx = mi,
            .scale = m.scale,
            .targetName = NULL};

    // Scene px -> ideal mm, exactly as the sig360 path converts its centroid.
    bacpac->sampler->img2ideal(&singleReport.Center);
    singleReport.Center = acvVecMult(singleReport.Center, mmpp);
    singleReport.LTBound = singleReport.Center;
    singleReport.RBBound = singleReport.Center;

    // line2Dup's rotation sign is inverted relative to the sig360 measurement
    // convention (TreeExecution/calipers). Flip the rotation-from-reference back
    // to that convention; the reference offset (reg angle, baked in via
    // setAngleOffset) is preserved so the upright case reads identically. The
    // matcher's flip path already negates internally, so flipped matches use the
    // angle as-is.
    float reg_deg = reg_angle_rad * 180.0f / (float)M_PI;
    // Object rotation in the def frame. line2Dup's angle is opposite-handed to the
    // measurement convention, hence the base "2*reg - m.angle" (non-flip). A mirror
    // REVERSES the sense of rotation, so a flipped match needs the negated base
    // (verified against the sig360 path, which reports +127.3deg for a flipped frame
    // where the un-negated shape formula gave -128.4deg -> angle measure 149deg vs
    // the correct 0.87deg). flip_f=-1 below applies the mirror itself.
    float corr_deg = (m.flipped ? -1.0f : 1.0f) * (2.0f * reg_deg - m.angle) + (float)angOffDeg;
    float ang = corr_deg * (float)M_PI / 180.0f;
    if (dbg)
      fprintf(stderr, "[SHAPE_DBG]  -> Center_mm=(%.4f,%.4f) m.angle=%.2f corr=%.2f flip=%d\n",
              singleReport.Center.x, singleReport.Center.y, m.angle, corr_deg, (int)m.flipped);
    // Localization trust (emit-only first cut: report residual/inliers and the tripped
    // gate; does NOT yet force judges NA -- that lands after the fleet false-flag budget
    // is measured). See docs/SBM_TRUST_SCORE_DESIGN.md.
    singleReport.trust_residual = m.refine_residual;
    singleReport.trust_npts     = m.refine_npts;
    singleReport.trust_ninliers = m.refine_ninliers;
    singleReport.trust_code[0]  = 0;
    // Ambiguity: the best OTHER pose residual at this location (the alternates NMS kept
    // in the same group -- mirror / alias, already refined this frame). If an alternate
    // fits about as well as the chosen pose, the pick is a coin flip (the mirror-lock
    // case coarse similarity cannot see). alt_residual = min refine_residual over other
    // same-group members.
    float altRes = -1.0f, altScore = -1.0f, faceAltScore = -1.0f;
    if (m.group >= 0) {
      for (size_t _j = 0; _j < ms.size(); ++_j) {
        if ((int)_j == mi) continue;
        if (ms[_j].group != m.group) continue;
        // Face confidence: the best coarse score the OTHER face reached at this
        // place, whatever its angle. Near the chosen score = the faces are
        // indistinguishable to the coarse stage (mirror-symmetric part, or a
        // template that lost its handedness); far below = the face is certain.
        if (ms[_j].flipped != m.flipped && ms[_j].score > faceAltScore) faceAltScore = ms[_j].score;
        // A genuinely different pose, not a near-duplicate in the same basin.
        float _da = std::fabs(ms[_j].angle - m.angle); if (_da > 180.f) _da = 360.f - _da;
        if (_da < 5.0f && ms[_j].flipped == m.flipped) continue;
        if (ms[_j].score > altScore) altScore = ms[_j].score;
        if (ms[_j].refine_residual < 0.0f) continue;
        if (altRes < 0.0f || ms[_j].refine_residual < altRes) altRes = ms[_j].refine_residual;
      }
    }
    singleReport.trust_alt_residual   = altRes;
    singleReport.trust_alt_score      = altScore;
    singleReport.trust_face_alt_score = faceAltScore;
    {
      // Def first (per-recipe, set from the deformation budget), env as the bench
      // override, then the global default.
      static const float kResMaxEnv = getenv("SBM_TRUST_RES_MAX") ? (float)atof(getenv("SBM_TRUST_RES_MAX")) : 3.0f;   // loose by design: a recipe tightens it
      static const float kInlFracEnv = getenv("SBM_TRUST_INL_FRAC") ? (float)atof(getenv("SBM_TRUST_INL_FRAC")) : 0.75f;
      const float kResMax  = shape_trust_res_max  > 0.0f ? shape_trust_res_max  : kResMaxEnv;
      const float kInlFrac = shape_trust_inl_frac > 0.0f ? shape_trust_inl_frac : kInlFracEnv;
      static const float kAmbPx  = getenv("SBM_TRUST_AMB_PX")  ? (float)atof(getenv("SBM_TRUST_AMB_PX"))  : 0.3f;
      static const float kAmbRat = getenv("SBM_TRUST_AMB_RATIO") ? (float)atof(getenv("SBM_TRUST_AMB_RATIO")) : 1.5f;
      if (m.refine_residual >= 0.0f && m.refine_residual > kResMax)
        snprintf(singleReport.trust_code, sizeof(singleReport.trust_code), "poor_fit");
      else if (m.refine_npts > 0 && m.refine_ninliers < (int)std::ceil(kInlFrac * m.refine_npts))
        snprintf(singleReport.trust_code, sizeof(singleReport.trust_code), "low_inliers");
      else if (altRes >= 0.0f && m.refine_residual >= 0.0f &&
               (altRes - m.refine_residual < kAmbPx || altRes < kAmbRat * m.refine_residual))
        snprintf(singleReport.trust_code, sizeof(singleReport.trust_code), "ambiguous_pose");
    }
    int ret = SingleMatching_shape(bacpac, singleReport, ang, m.flipped, m.score / 100.0f);
    if (dbg)
      fprintf(stderr, "[SHAPE_DBG]     ret=%d rotate=%.4f group=%d\n", ret, singleReport.rotate, m.group);
    if (ret == 0)
    {
      // Trust -> judges. A pose that failed a trust gate must not hand out PASS
      // verdicts (uInsp 不可檢錯): every judge of this detection goes NA, then the
      // judge's own NAasNG applies, exactly as if the judge had not measured.
      // ambiguous_pose NEVER forces: if the recipe has an orientation-essential
      // judge, that judge already accepted THIS pose (ret==0) or rejected it (-2);
      // if it has none, the operator declared orientation irrelevant (symmetric
      // part) and the alias pose measures the same thing. Forcing it NA rejected
      // every good frame of ok37/38/67/221 on the bench. It stays emit-only.
      if (shape_trust_na && singleReport.trust_code[0])
      {
        const bool ambiguous = strcmp(singleReport.trust_code, "ambiguous_pose") == 0;
        if (!ambiguous)
        {
          for (auto &jr : *singleReport.judgeReports)
          {
            jr.status = (jr.def && jr.def->NAasNG)
                          ? FeatureReport_sig360_circle_line_single::STATUS_FAILURE
                          : FeatureReport_sig360_circle_line_single::STATUS_NA;
            jr.measured_val = NAN;
          }
          singleReport.trust_forced_na = true;
          LOGI("[shape] trust gate '%s' (res %.3f alt %.3f inl %d/%d) forced %d judge(s) NA",
               singleReport.trust_code, singleReport.trust_residual, singleReport.trust_alt_residual,
               singleReport.trust_ninliers, singleReport.trust_npts, (int)singleReport.judgeReports->size());
        }
      }
      reports.push_back(singleReport);
      if (m.group >= 0) group_done.insert(m.group);
    }
    // ret == -2: an orientation-essential judge rejected THIS pose; the next
    // member of the group, if any, gets its turn when the loop reaches it.
  }

  // A REJECTED CANDIDATE IS NOT A FAILED LOCATE.
  //
  // locate.reason is documented as "empty when the locate succeeded", and with
  // one candidate per location that held: the only way to set it was to end
  // with nothing. Now that shape_nms_angle can keep several poses at one place,
  // the normal GOOD outcome is that the wrong ones are rejected and one
  // survives -- and each rejection wrote a reason. Leaving it there would hand
  // a perfectly located part a sentence explaining why it was not found.
  //
  // The reason is worth keeping only when it answers "where is the object",
  // which is only a question when there is none.
  if (!reports.empty())
  {
    auto &L = report.data.sig360_circle_line.locate;
    L.reason[0] = 0; L.code[0] = 0;
  }
  // COARSE-ONLY IS NOT A COMPLAINT ABOUT THIS FRAME, IT IS A FACT ABOUT THE DEF,
  // and it has to be on every report, found or not. Stamped AFTER the clear
  // above, and only into an empty slot: a real locate failure (no_candidate,
  // below_thres) answers a more urgent question and keeps its place.
  if (shape_coarse_only)
  {
    auto &L = report.data.sig360_circle_line.locate;
    if (L.code[0] == 0)
    {
      snprintf(L.code, sizeof(L.code), "coarse_only");
      snprintf(L.reason, sizeof(L.reason),
               "SBM coarse locating only: the def's features carry no ROI windows "
               "(accuracy a few px, not sub-pixel). Open the SBM studio, press "
               "generate, and save.");
    }
  }
  // The def asked for sbm-lite and something else is locating. Same rule.
  if (shape_lite_want && !liteLocator)
  {
    auto &L = report.data.sig360_circle_line.locate;
    if (L.code[0] == 0)
    {
      snprintf(L.code, sizeof(L.code), "lite_off");
      snprintf(L.reason, sizeof(L.reason), "SBM lite is not running (%.120s); the SBM matcher is used.", shape_lite_reason);
    }
  }
  // Same shape of fact: the def's extraction knobs are not what its cache was
  // built with. Only into an empty slot -- it changes nothing about this frame.
  if (shape_cache_stale)
  {
    auto &L = report.data.sig360_circle_line.locate;
    if (L.code[0] == 0)
    {
      snprintf(L.code, sizeof(L.code), "cache_stale");
      snprintf(L.reason, sizeof(L.reason),
               "the def's shape_num_features / thresholds differ from the features it "
               "carries; the cache runs, the knobs do nothing until regenerated.");
    }
  }
  return 0;
}

int FeatureManager_sig360_circle_line::SingleMatching_shape(
    FeatureManager_BacPac *bacpac,
    FeatureReport_sig360_circle_line_single &singleReport,
    float matched_angle, bool isInv, float similarity)
{
  vector<FeatureReport_circleReport>      &detectedCircles      = *singleReport.detectedCircles;
  vector<FeatureReport_lineReport>        &detectedLines        = *singleReport.detectedLines;
  vector<FeatureReport_auxPointReport>    &detectedAuxPoints    = *singleReport.detectedAuxPoints;
  vector<FeatureReport_searchPointReport> &detectedSearchPoints = *singleReport.detectedSearchPoints;
  vector<FeatureReport_objDetectReport>   &detectedObjDetects   = *singleReport.detectedObjDetects;
  vector<FeatureReport_judgeReport>       &judgeReports         = *singleReport.judgeReports;

  cv::Mat _eT_cv = p_cropImg_cv;                 // full-res original (set by caller)
  edgeTracking eT(_eT_cv, cropOffset, bacpac);

  { // pre-allocate + bind defs (mirror SingleMatching)
    detectedCircles.resize(featureCircleList.size());
    detectedLines.resize(featureLineList.size());
    detectedAuxPoints.resize(auxPointList.size());
    detectedSearchPoints.resize(searchPointList.size());
    detectedObjDetects.resize(objDetectList.size());
    judgeReports.resize(judgeList.size());
    for (int j = 0; j < featureLineList.size(); j++)   detectedLines[j].def        = &(featureLineList[j]);
    for (int j = 0; j < featureCircleList.size(); j++) detectedCircles[j].def      = &(featureCircleList[j]);
    for (int j = 0; j < judgeList.size(); j++)         judgeReports[j].def         = &(judgeList[j]);
    for (int j = 0; j < auxPointList.size(); j++)      detectedAuxPoints[j].def    = &(auxPointList[j]);
    for (int j = 0; j < searchPointList.size(); j++)   detectedSearchPoints[j].def = &(searchPointList[j]);
    for (int j = 0; j < objDetectList.size(); j++)     detectedObjDetects[j].def   = &(objDetectList[j]);
    RESET_REPORT(singleReport);
  }

  cm.center      = acv_XY(0, 0);
  cm.mode        = this->morph_mode;
  cm.reg         = this->morph_reg;
  cm.outlier_k   = this->morph_outlier_k;
  cm.min_anchors = this->morph_min_anchors;
  cm.tps_lambda  = this->morph_tps_lambda;

  singleReport.similarity = similarity;

  // ---- pose setup (mirror SingleMatching 5137-5167) ----
  float angle = matched_angle;
  float rot_report = angle;
  while (rot_report >   (float)M_PI) rot_report -= (float)(2 * M_PI);
  while (rot_report <= -(float)M_PI) rot_report += (float)(2 * M_PI);
  singleReport.rotate = rot_report;
  singleReport.isFlipped = isInv;

  angle = -angle;                                // rotate template to match object
  float flip_f = isInv ? -1 : 1;
  float mmpp = bacpac->sampler->mmpP_ideal();
  float ppmm = 1 / mmpp;
  acv_XY calibCen = singleReport.Center;
  calibCen.x *= ppmm;
  calibCen.y *= ppmm;
  float cached_cos = cos(angle);
  float cached_sin = sin(angle);

  // ---- locating-anchor morph loop (mirror SingleMatching 5172-5259) ----
  mephase::Timer _ph_morph("morph");
  for (int j = 0; j < detectedSearchPoints.size(); j++)
    cm.anchorPairs[j].to = acv_XY(NAN, NAN);
  cm.resetTransform();
  // Relaxation/learning-rate for the re-location iteration (def "morph_alpha", env
  // MORPH_ALPHA override; <1 damps overshoot to converge on large deformations).
  morph_place_alpha = morph_alpha;
  if (const char *ma = getenv("MORPH_ALPHA")) { float a = atof(ma); if (a > 0 && a <= 1) morph_place_alpha = a; }
  std::vector<acv_XY> prev_to(cm.anchorPairs.size(), acv_XY(NAN, NAN));
  for (int k = 0; k < morph_max_iter; k++)
  {
    RESET_REPORT(singleReport);
    for (int j = 0; j < searchPointList.size(); j++)
    {
      if (searchPointList[j].data.anglefollow.locating_anchor == false) continue;
      TreeExecution(searchPointList[j].id, singleReport, eT,
                    calibCen, mmpp, cached_cos, cached_sin, flip_f);
    }
    for (int j = 0; j < detectedSearchPoints.size(); j++)
    {
      cm.anchorPairs[j].to = acv_XY(NAN, NAN);
      if (detectedSearchPoints[j].def->data.anglefollow.locating_anchor != true) continue;
      if (detectedSearchPoints[j].status != FeatureReport_sig360_circle_line_single::STATUS_SUCCESS) continue;
      acv_XY locatedPtOnTemplate = Image_mm_Domain_TO_TemplateDomain(
          detectedSearchPoints[j].pt, cached_sin, cached_cos, flip_f, calibCen, mmpp);
      cm.anchorPairs[j].to = locatedPtOnTemplate;
      if (synth_field_enabled()) {
        acv_XY d = synth_morph_field(cm.anchorPairs[j].from);
        cm.anchorPairs[j].to.x += d.x;
        cm.anchorPairs[j].to.y += d.y;
      }
    }
    cm.solve();
    morph_dump(cm, searchPointList, k);
    if (k + 1 < morph_max_iter)
    {
      float maxd = 0; bool any_prev = false;
      for (size_t j = 0; j < cm.anchorPairs.size(); j++)
      {
        acv_XY cur = cm.anchorPairs[j].to;
        if (cur.x != cur.x) continue;
        if (prev_to[j].x == prev_to[j].x)
        {
          float d = acvDistance(cur, prev_to[j]);
          if (d > maxd) maxd = d;
          any_prev = true;
        }
        prev_to[j] = cur;
      }
      if (getenv("MORPH_ITER_DBG"))
        fprintf(stderr, "[MORPH_ITER] iter=%d anchor maxd=%.5f mm (tol=%.5f)\n", k, maxd, morph_tol_mm);
      if (any_prev && maxd < morph_tol_mm) break;
    }
  }
  morph_place_alpha = 1.0f;   // final measurement uses the full converged warp

  // ---- official measurement (mirror SingleMatching 5261-5314) ----
  _ph_morph.stop();
  ME_PHASE("measure");
  RESET_REPORT(singleReport);
  for (int j = 0; j < judgeReports.size(); j++)
  {
    FeatureReport_judgeDef &def = *judgeReports[j].def;
    if (def.orientation_essential != true) continue;
    int status = TreeExecution(def.id, singleReport, eT,
                               calibCen, mmpp, cached_cos, cached_sin, flip_f);
    if (status != FeatureReport_sig360_circle_line_single::STATUS_SUCCESS)
    {
      // SAY WHY THE OBJECT DISAPPEARED.
      //
      // The caller drops a detection that returns non-zero, so this `return -2`
      // deletes the whole object from the report: zero detections, error 0,
      // nothing else. From the editor that is a CHECK that does nothing at all
      // -- no hits move, no line snaps, no message -- and the actual cause can
      // be one dragged line whose caliper no longer reaches its edge (margin is
      // often 0.2mm; drag further than that and the fit is NA, and if the
      // feature feeds an orientation-essential judge the whole detection goes
      // with it).
      //
      // locate is the field for exactly this: its own comment is "WHY THERE IS
      // NO OBJECT, when there is no object". Rejecting is right; rejecting in
      // silence is what made a one-line edit look like a broken button.
      auto &L = report.data.sig360_circle_line.locate;
      // code is char[16]. "orientation_judge" truncated to "orientation_jud",
      // and a code that only exists in truncated form is one nobody can grep.
      snprintf(L.code, sizeof(L.code), "orient_judge");
      // NA AND FAILURE ARE NOT THE SAME SENTENCE.
      //
      // Both reject the detection, and saying "did not measure" for both is
      // wrong half the time and misleading exactly when it costs most: a judge
      // that measured cleanly and came out of tolerance reads as a measurement
      // that never happened, so the operator goes looking at the caliper -- which
      // is sitting perfectly on the edge -- instead of at the limits.
      //
      // The number and the window are what make it actionable. Without them
      // "rejected" is a verdict with no evidence.
      //
      // Kept inside reason[160]: the long version read better and arrived
      // truncated, losing the explanation it existed for. Name, value and
      // window first, because those are the three a person acts on.
      const float v = judgeReports[j].measured_val;
      if (status == FeatureReport_sig360_circle_line_single::STATUS_NA)
        snprintf(L.reason, sizeof(L.reason),
                 "orientation-essential judge '%s' could not be measured -- detection "
                 "rejected (it is what tells the part's orientation apart)",
                 def.name);
      else
        snprintf(L.reason, sizeof(L.reason),
                 "orientation-essential judge '%s' measured %.4f, outside %.4f~%.4f -- "
                 "detection rejected: that window decides which way round the part is",
                 def.name, v, def.LSL, def.USL);
      return -2;   // orientation-essential judge failed -> reject this detection
    }
  }

  TreeExecution(singleReport, eT, calibCen, mmpp, cached_cos, cached_sin, flip_f);
  SET_UNSET_REPORT_NA(singleReport);
  return 0;
}

int ContourSignature::RESET(int Len)
{
  mean = NAN;
  sigma = NAN;
  signature_data.resize(Len);
  return 0;
}

bool ContourSignature::resampleFromCenter(acv_XY center)
{
  // v2 helper: rebuild signature_data from cartesian_ideal as seen from
  // `center`. Mirrors convertContourGrid2Signature exactly (same binning,
  // same per-segment interpolateSignData between consecutive walk-order
  // points, same max-R update). Critical for v2 -- different gap-fill
  // semantics produce a 180-deg-shifted signature that breaks rotation match.
  const int N = (int)signature_data.size();
  if (N == 0 || cartesian_ideal.empty()) return false;
  for (int i = 0; i < N; i++) { signature_data[i].x = 0; signature_data[i].y = 0; }
  int preIdx = -1;
  for (const acv_XY &p : cartesian_ideal)
  {
    float dx = p.x - center.x;
    float dy = p.y - center.y;
    if (dx != dx || dy != dy) continue;
    // Numerical-noise guard mirroring convertContourGrid2Signature's
    // `|diffY| < 0.1` px skip, scaled to the cartesian's unit (mm here) by
    // the caller via dy_skip_thres.
    if (dy_skip_thres > 0 && dy < dy_skip_thres && dy > -dy_skip_thres) continue;
    float theta = acvFAtan2(dy, dx);
    int idx = (int)round(N * theta / (2 * M_PI));
    if (idx < 0) idx += N;
    if (idx >= N) idx -= N;
    if (preIdx == -1) preIdx = idx;
    float R = hypot(dx, dy);
    if (signature_data[idx].x < R)
    {
      signature_data[idx].x = R;
      signature_data[idx].y = theta;
      interpolateSignData(signature_data, preIdx, idx);
    }
    preIdx = idx;
  }
  sample_center = center;
  return true;
}

int ContourSignature::CalcInfo()
{
  mean = NAN;
  sigma = NAN;
  if (signature_data.size() == 0)
    return -1;
  float _mean = 0;
  float _sigma = 0;

  float _Angleoffset = 0;
  for (int i = 0; i < signature_data.size(); i++)
  {
    float x = signature_data[i].x;
    _mean += x;
    _sigma += x * x;

    float angleCenter = i * 2 * M_PI / signature_data.size();
    float angleDiff = signature_data[i].y - angleCenter;

    if (angleDiff > M_PI)
      angleDiff -= 2 * M_PI;
    else if (angleDiff < -M_PI)
      angleDiff += 2 * M_PI;
    // LOGI("center:%f,angleDiff:%f",angleCenter,angleDiff);
    _Angleoffset += angleDiff;
  }

  _Angleoffset /= signature_data.size();
  _mean /= signature_data.size();
  _sigma /= signature_data.size();
  _sigma = sqrt(_sigma - _mean * _mean);
  angleOffset = _Angleoffset;
  mean = _mean;
  sigma = _sigma;
  return 0;
}

int ContourSignature::RELOAD(cJSON *sig_json)
{
  RESET(0);
  cJSON *signature_magnitude;
  cJSON *signature_angle;
  if (!(getDataFromJsonObj(sig_json, "magnitude", (void **)&signature_magnitude) & cJSON_Array))
  {
    LOGE("The signature_magnitude is not an cJSON_Array");
    return -1;
  }

  if (!(getDataFromJsonObj(sig_json, "angle", (void **)&signature_angle) & cJSON_Array))
  {
    LOGE("The signature_angle is not an cJSON_Array");
    return -1;
  }

  if (cJSON_GetArraySize(signature_magnitude) != cJSON_GetArraySize(signature_angle))
  {
    LOGE("The signature_angle and signature_magnitude doesn't have same length");
    return -1;
  }

  for (int i = 0; i < cJSON_GetArraySize(signature_magnitude); i++)
  {
    double *pnum_mag;
    if (!(getDataFromJsonObj(signature_magnitude, i, (void **)&pnum_mag) & cJSON_Number))
    {
      return -1;
    }

    double *pnum_ang;
    if (!(getDataFromJsonObj(signature_angle, i, (void **)&pnum_ang) & cJSON_Number))
    {
      return -1;
    }
    acv_XY dat((float)*pnum_mag, (float)*pnum_ang);

    signature_data.push_back(dat);
  }

  CalcInfo();
  return 0;
}

ContourSignature::ContourSignature(cJSON *jsonObj)
{
  int ret_err = RELOAD(jsonObj);
  if (ret_err)
    throw std::invalid_argument("The json signature data isn't correct {magnitude:[N numbers],angle:[N numbers]}");
}

ContourSignature::ContourSignature(int len)
{
  RESET(len);
}

float ContourSignature::match_min_error(ContourSignature &s,
                                        float searchAngleOffset, float searchAngleRange, int facing,
                                        bool *ret_isInv, float *ret_angle)
{
  return SignatureMinMatching(s.signature_data, signature_data,
                              searchAngleOffset, searchAngleRange, facing,
                              ret_isInv, ret_angle);
}

void ContourSignature::match_span(ContourSignature &s,
                                  float offset1, float offset2, int count, vector<acv_XY> &error, float stride, bool flip)
{
  error.resize(0);
  for (int i = 0; i < count; i++)
  {
    float offset = offset1 + (offset2 - offset1) * i / (count);
    float err = SignatureMatchingError(&(signature_data[0]), offset, &(s.signature_data[0]), signature_data.size(), stride, flip);
    error.push_back(acv_XY(offset, err));
  }

  return;
}
