/* SPDX-License-Identifier: LGPL-2.1-or-later */
/*
 * Auto white balance core: illuminant estimate on the sensor's calibrated
 * locus, with a tint axis, scene priors and confidence weighted tracking.
 *
 * No dependencies beyond the C++17 standard library, so the same file builds
 * into the libcamera simple IPA (packages/libcamera patch 0034), into
 * phone-hdrplus and into the offline tests (camera-isp/awb/tests).
 *
 * The canonical copy is port/camera-isp/awb/awb_core.{h,cpp}; the design is in
 * port/camera-isp/AWB-DESIGN.md.
 */

#pragma once

#include <stdint.h>
#include <vector>

namespace awbcore {

/* Scene brightness prior anchor: see Tuning::luxAnchors */
struct LuxAnchor {
	float lux;	/* lux index (1.03x exposure steps; higher is darker) */
	float mired;	/* most likely illuminant */
	float sigma;	/* mireds */
	float floor;	/* weight far from it, 0..1 */
};

/*
 * Per sensor tuning. `locus`, `fluorescent`, `cct`, `strength` and `sigma` are
 * the keys of the tuning file's Awb block; the rest have defaults that hold for
 * all four sensors of the 10T and may be overridden there.
 */
struct Tuning {
	/* grey points (R/G, B/G) of the stock illuminants, any order */
	std::vector<float> locus;
	/* grey points of lamps off the locus (fluorescent tubes) */
	std::vector<float> fluorescent;
	/* colour temperature of each locus point, K (optional) */
	std::vector<float> cct;
	/* share of the illuminant colour removed at 2800 K and below (1 above 5000 K) */
	float strength = 0.92f;
	/* how far from the illuminant a pixel still counts as neutral, log2 units */
	float sigma = 0.12f;

	/* tint prior (standard deviations, log2 units perpendicular to the locus) */
	float magentaSigma = 0.05f;
	float greenSigmaOutdoor = 0.04f;
	float greenSigmaIndoor = 0.07f;
	/* ambient colour sensor prior */
	float ambientSigma = 45.0f;	/* mireds */
	float ambientFloor = 0.25f;
	/* lux index prior; empty means the defaults */
	std::vector<LuxAnchor> luxAnchors;
};

/*
 * One chromaticity sample: log2(R/G), log2(B/G), its weight, and the mean green
 * level of its pixels (linear, any unit; 0 when unknown).
 */
struct Sample {
	float u, v, w;
	float y = 0.0f;
};

/* What is known about the scene besides its colours */
struct Scene {
	bool luxValid = false;
	float luxIndex = 0.0f;
	/* ambient colour sensor (rear TCS3408): kelvin and lux */
	bool ambientValid = false;
	float ambientKelvin = 0.0f;
	float ambientLux = 0.0f;
};

struct Estimate {
	bool valid = false;
	float u = 0.0f, v = 0.0f;	/* illuminant, log2(R/G) and log2(B/G) */
	float mired = 0.0f;		/* position along the locus */
	float tint = 0.0f;		/* distance from the locus, green positive */
	float share = 0.0f;		/* weight that is neutral under it, 0..1 */
	float others = 0.0f;		/* weight that is clearly not neutral under it */
	float runnerUp = 0.0f;		/* score of the best other explanation / best */
	float brighter = 0.0f;		/* weight that is brighter than its white would be */
	float confidence = 0.0f;	/* 0..1 */
};

/* The sensor's illuminant model: locus, tint axis, priors and the estimator */
class Model
{
public:
	bool init(const Tuning &tuning);
	bool valid() const { return valid_; }

	float miredMin() const { return mMin_; }
	float miredMax() const { return mMax_; }
	float tintMin() const { return dLo_; }
	float tintMax() const { return dHi_; }

	/* The locus point at `mired`, moved `tint` towards green */
	void point(float mired, float tint, float &u, float &v) const;
	/* The locus coordinates of a chromaticity */
	void project(float u, float v, float &mired, float &tint) const;

	/* Prior of an illuminant (0..1) */
	float prior(float mired, float tint, const Scene &scene) const;
	/* The most likely illuminant without looking at the picture */
	float priorMired(const Scene &scene) const;

	Estimate estimate(const std::vector<Sample> &samples, const Scene &scene) const;

	/*
	 * Gains (G is 1) that remove the illuminant (u, v). Warm light is
	 * removed a little less (Tuning::strength), along the locus only: the
	 * tint always goes completely.
	 */
	void gains(float u, float v, float &gainR, float &gainB) const;

	const Tuning &tuning() const { return t_; }

private:
	struct Node {
		float m, u, v;		/* locus point */
		float tu, tv;		/* unit tangent towards warm */
		float gu, gv;		/* unit normal towards green */
		float speed;		/* log2 units per mired */
	};
	struct Fluo {
		float u, v, m, d;
	};

	void evalLocus(double mired, double &u, double &v, double &du, double &dv) const;
	Node node(float mired) const;
	void luxPrior(const Scene &scene, float &target, float &sigma, float &floor) const;
	float luxWeight(float mired, const Scene &scene) const;
	float luxTarget(const Scene &scene) const;
	float indoorness(const Scene &scene) const;
	float tintWeight(float mired, float tint, float u, float v, float indoor) const;
	float baseWeight(float mired) const;
	float ambientWeight(float mired, const Scene &scene) const;

	Tuning t_;
	bool valid_ = false;

	/* monotone cubic through the grey points: u over s = u - v */
	std::vector<double> ks_, ku_, kd_;
	/* mired = a_ + b_ * s */
	double a_ = 0.0, b_ = 1.0;

	float mMin_ = 0.0f, mMax_ = 0.0f;
	float dLo_ = 0.0f, dHi_ = 0.0f;
	std::vector<Node> table_;	/* every kTableStep mireds */
	std::vector<Fluo> fluo_;
};

/* What the pipeline applies */
struct Output {
	bool valid = false;		/* an illuminant was estimated at least once */
	float u = 0.0f, v = 0.0f;	/* tracked illuminant */
	float kelvin = 0.0f;		/* its colour temperature (picks the colour matrix) */
	float tint = 0.0f;
	float gainR = 1.0f, gainB = 1.0f;
	Estimate last;			/* the estimate of this run, for logs */
	float kalmanGain = 0.0f;
};

/*
 * The model plus the state over time: a scalar Kalman filter on (u, v) whose
 * measurement noise follows the confidence of each estimate.
 */
class Engine
{
public:
	bool init(const Tuning &tuning);
	bool valid() const { return model_.valid(); }
	const Model &model() const { return model_; }

	/* Forget the scene (camera start) */
	void reset();
	/* The output before any statistics: the locus at `kelvin` */
	Output start(float kelvin) const;
	/* One statistics run */
	Output step(const std::vector<Sample> &samples, const Scene &scene);

private:
	Output output(float u, float v) const;

	Model model_;
	bool tracking_ = false;
	float u_ = 0.0f, v_ = 0.0f;
	float p_ = 0.0f;		/* variance of the state */
	bool haveLux_ = false;
	float lastLux_ = 0.0f;
	bool haveAmbient_ = false;
	float lastAmbientMired_ = 0.0f;
	unsigned int suspect_ = 0;	/* runs the estimate has disagreed with the state */
};

/*
 * Samples from a chromaticity histogram: n x n bins of `step` from `min`,
 * row-major with v as rows. sumU, sumV and sumY, when given, hold the weighted
 * sums of u, v and the green level of each bin, so a sample sits at the bin's
 * centroid, not its centre, and knows how bright its pixels are.
 */
void samplesFromHistogram(const uint32_t *hist, const float *sumU, const float *sumV,
			  const float *sumY,
			  unsigned int n, float min, float step,
			  std::vector<Sample> &out);

/*
 * One reading of the ambient colour sensor as phone-cct prints it:
 * {"cct":5123.0,"lux":310.5,"x":0.3412,"y":0.3581}. Returns false when the
 * text has no usable reading (covered sensor, out of range).
 */
bool parseAmbient(const char *text, float &kelvin, float &lux);

} /* namespace awbcore */
