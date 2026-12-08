/* SPDX-License-Identifier: LGPL-2.1-or-later */
/*
 * Auto white balance core, see awb_core.h and port/camera-isp/AWB-DESIGN.md
 */

#include "awb_core.h"

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <cstring>

namespace awbcore {

namespace {

/* Illuminants considered: 12000 K to 1786 K, where the grey points reach that far */
constexpr float kMiredCold = 83.3f;
constexpr float kMiredWarm = 560.0f;
/* Locus table and candidate grid */
constexpr float kTableStep = 2.0f;	/* mireds */
constexpr float kTableMargin = 30.0f;
constexpr float kTangentSpan = 40.0f;	/* mireds either side */
constexpr float kColStep = 8.0f;	/* mireds */
constexpr float kRowStep = 0.04f;	/* log2 units of tint */
constexpr float kTintMagenta = -0.08f;
/* Fluorescent grey points: how close a candidate must be, and their prior */
constexpr float kFluoSigma = 0.07f;
constexpr float kFluoOutdoor = 0.03f;
constexpr float kFluoIndoor = 0.70f;
/* Lamps with a tint (LED, fluorescent) lie between these colour temperatures */
constexpr float kLampCold = 160.0f;	/* 6250 K */
constexpr float kLampWarm = 400.0f;	/* 2500 K */
constexpr float kLampTaper = 40.0f;
/* Estimate */
constexpr float kMinShare = 0.02f;
constexpr float kFullShare = 0.10f;
/* An unlikely light needs more evidence: below this prior the evidence counts for less */
constexpr float kPriorFull = 0.25f;
constexpr float kRefineMired = 12.0f;
constexpr float kRefineTint = 0.05f;
/*
 * Nothing reflects more than white: indoors, weight that would be brighter than
 * the candidate's own white counts against it. Thresholds in stops, since light
 * falls unevenly; beyond kBrightReach in chromaticity it is a lamp or a screen.
 */
constexpr float kBrightLambda = 4.0f;
constexpr float kBrightFrom = 0.38f;	/* 1.3 times the white */
constexpr float kBrightFull = 1.0f;	/* twice */
constexpr float kBrightReach = 0.8f;
/* Outdoors only candidates this much warmer than daylight can be a surface taken for the light */
constexpr float kBrightWarmth = 60.0f;	/* mireds */
/*
 * A grey surface puts its peak on the candidate. When the centroid of what a
 * candidate calls neutral sits well away from it, that is the edge of a colour
 * outside the field of illuminants (skin, a painted wall), not a grey surface.
 */
constexpr float kPeakFull = 0.35f;	/* in sigmas */
constexpr float kPeakNone = 0.90f;
/* A big step of the estimate without a change of exposure is a change of scene */
constexpr float kSuspectStep = 0.10f;
constexpr float kSuspectClear = 0.05f;
constexpr unsigned int kSuspectRuns = 24;	/* 3 s at 30 fps */
constexpr float kSuspectFloor = 0.15f;
/* Tracking: measurement noise at full confidence, drift per run, start */
constexpr float kR0 = 0.02f * 0.02f;
constexpr float kQ = 0.5f * kR0;
constexpr float kPMax = 100.0f * kR0;
constexpr float kPChange = 6.0f * kR0;
constexpr float kMinConfidence = 0.04f;
constexpr float kLuxChange = 25.0f;
constexpr float kAmbientChange = 40.0f;	/* mireds */
/* Warm light is corrected a little less: from 5000 K down to 2800 K */
constexpr float kAdaptFull = 5000.0f;
constexpr float kAdaptSpan = 2200.0f;
constexpr float kAdaptRef = 5500.0f;
constexpr float kGainMin = 0.4f;
constexpr float kGainMax = 6.0f;

/* Scene brightness prior (hand set on the phone for libcamera 0.7.2-18, patch 0033) */
constexpr LuxAnchor kLuxAnchors[] = {
	{ 150.0f, 172.0f, 85.0f, 0.35f },	/* sun */
	{ 220.0f, 195.0f, 120.0f, 0.60f },	/* window, shade */
	{ 290.0f, 245.0f, 135.0f, 0.55f },	/* indoor */
	{ 380.0f, 285.0f, 140.0f, 0.50f },	/* dim */
};

inline float smoothstep(float e0, float e1, float x)
{
	const float t = std::clamp((x - e0) / (e1 - e0), 0.0f, 1.0f);
	return t * t * (3.0f - 2.0f * t);
}

/* Fritsch-Carlson slopes of a monotone cubic through (x[i], y[i]) */
void monotoneSlopes(const std::vector<double> &x, const std::vector<double> &y,
		    std::vector<double> &m)
{
	const size_t n = x.size();
	m.assign(n, 0.0);
	if (n < 2)
		return;

	std::vector<double> d(n - 1);
	for (size_t i = 0; i + 1 < n; i++)
		d[i] = (y[i + 1] - y[i]) / (x[i + 1] - x[i]);

	m[0] = d[0];
	m[n - 1] = d[n - 2];
	for (size_t i = 1; i + 1 < n; i++) {
		if (d[i - 1] * d[i] <= 0.0)
			continue;
		const double h0 = x[i] - x[i - 1];
		const double h1 = x[i + 1] - x[i];
		const double w0 = 2.0 * h1 + h0;
		const double w1 = h1 + 2.0 * h0;
		m[i] = (w0 + w1) / (w0 / d[i - 1] + w1 / d[i]);
	}
}

/* The cubic and its derivative; straight lines beyond the ends */
void hermite(const std::vector<double> &x, const std::vector<double> &y,
	     const std::vector<double> &m, double xq, double &yq, double &dyq)
{
	const size_t n = x.size();
	if (xq <= x.front()) {
		yq = y.front() + m.front() * (xq - x.front());
		dyq = m.front();
		return;
	}
	if (xq >= x.back()) {
		yq = y.back() + m.back() * (xq - x.back());
		dyq = m.back();
		return;
	}

	size_t i = 0;
	while (i + 2 < n && x[i + 1] < xq)
		i++;

	const double h = x[i + 1] - x[i];
	const double t = (xq - x[i]) / h;
	const double t2 = t * t, t3 = t2 * t;
	yq = (2 * t3 - 3 * t2 + 1) * y[i] + (t3 - 2 * t2 + t) * h * m[i] +
	     (-2 * t3 + 3 * t2) * y[i + 1] + (t3 - t2) * h * m[i + 1];
	dyq = ((6 * t2 - 6 * t) * y[i] + (-6 * t2 + 6 * t) * y[i + 1]) / h +
	      (3 * t2 - 4 * t + 1) * m[i] + (3 * t2 - 2 * t) * m[i + 1];
}

/* Least squares line y = a + b x; false when x does not spread */
bool fitLine(const std::vector<double> &x, const std::vector<double> &y, double &a, double &b)
{
	const size_t n = x.size();
	if (n < 2)
		return false;
	double mx = 0, my = 0;
	for (size_t i = 0; i < n; i++) {
		mx += x[i];
		my += y[i];
	}
	mx /= n;
	my /= n;
	double sxx = 0, sxy = 0;
	for (size_t i = 0; i < n; i++) {
		sxx += (x[i] - mx) * (x[i] - mx);
		sxy += (x[i] - mx) * (y[i] - my);
	}
	if (sxx < 0.02)
		return false;
	b = sxy / sxx;
	a = my - b * mx;
	return true;
}

} /* namespace */

/*
 * The locus. In log chromaticity a black body moves along a nearly straight
 * line, and its position on that line is linear in 1 / T (Wien), so
 * s = log2(R/B) = u - v is the natural parameter: the curve is a monotone cubic
 * u(s) through the stock grey points (v = u - s), and mired = a + b s is fitted
 * through the grey points whose temperature is known (2000 to 7000 K: D65, A,
 * horizon). The tuning file's labels beyond that range are clamped guesses
 * (10000, 10250, 10500 K for three different shade points) and are not used.
 */
bool Model::init(const Tuning &tuning)
{
	t_ = tuning;
	valid_ = false;
	ks_.clear();
	ku_.clear();
	kd_.clear();
	table_.clear();
	fluo_.clear();

	const size_t n = t_.locus.size() / 2;
	if (n < 2 || t_.locus.size() % 2)
		return false;
	const bool haveK = t_.cct.size() == n;

	struct Knot {
		double s, u, k;
	};
	std::vector<Knot> knots;
	for (size_t i = 0; i < n; i++) {
		const float rg = t_.locus[2 * i], bg = t_.locus[2 * i + 1];
		if (!(rg > 0.0f) || !(bg > 0.0f))
			continue;
		const double u = std::log2(rg), v = std::log2(bg);
		knots.push_back({ u - v, u, haveK ? t_.cct[i] : 0.0 });
	}
	std::sort(knots.begin(), knots.end(),
		  [](const Knot &a, const Knot &b) { return a.s < b.s; });
	std::vector<double> ls, lm, as, am;
	for (const Knot &k : knots) {
		if (!ks_.empty() && k.s - ks_.back() < 1e-3)
			continue;
		ks_.push_back(k.s);
		ku_.push_back(k.u);
		if (k.k >= 1500.0 && k.k <= 20000.0) {
			as.push_back(k.s);
			am.push_back(1e6 / k.k);
			if (k.k >= 2000.0 && k.k <= 7000.0) {
				ls.push_back(k.s);
				lm.push_back(1e6 / k.k);
			}
		}
	}
	if (ks_.size() < 2)
		return false;
	monotoneSlopes(ks_, ku_, kd_);

	/* mireds per unit of log2(R/B): 157 (main) to 283 (macro) on this phone */
	bool fitted = fitLine(ls, lm, a_, b_) && b_ > 60.0 && b_ < 500.0;
	if (!fitted)
		fitted = fitLine(as, am, a_, b_) && b_ > 60.0 && b_ < 500.0;
	if (!fitted) {
		/* no usable labels: a typical sensor (R/G = B/G near 5300 K) */
		a_ = 190.0;
		b_ = 165.0;
	}

	mMin_ = std::max<float>(kMiredCold, a_ + b_ * ks_.front());
	mMax_ = std::min<float>(kMiredWarm, a_ + b_ * ks_.back());
	if (mMax_ - mMin_ < 40.0f)
		return false;

	for (float m = mMin_ - kTableMargin; m <= mMax_ + kTableMargin + 0.01f; m += kTableStep)
		table_.push_back(node(m));
	valid_ = true;

	dLo_ = kTintMagenta;
	float dMax = 0.14f;
	for (size_t i = 0; i + 1 < t_.fluorescent.size(); i += 2) {
		const float rg = t_.fluorescent[i], bg = t_.fluorescent[i + 1];
		if (!(rg > 0.0f) || !(bg > 0.0f))
			continue;
		Fluo f;
		f.u = std::log2(rg);
		f.v = std::log2(bg);
		project(f.u, f.v, f.m, f.d);
		fluo_.push_back(f);
		dMax = std::max(dMax, f.d);
	}
	dHi_ = std::clamp(dMax + 0.06f, 0.20f, 0.52f);

	return true;
}

void Model::evalLocus(double mired, double &u, double &v, double &du, double &dv) const
{
	const double s = (mired - a_) / b_;
	double dus;
	hermite(ks_, ku_, kd_, s, u, dus);
	v = u - s;
	du = dus / b_;
	dv = (dus - 1.0) / b_;
}

Model::Node Model::node(float mired) const
{
	double u, v, du, dv;
	evalLocus(mired, u, v, du, dv);
	const double len = std::max(std::hypot(du, dv), 1e-9);
	Node nd;
	nd.m = mired;
	nd.u = u;
	nd.v = v;
	/*
	 * The direction of the locus over a stretch of it, not at the point: the
	 * grey points make it bend, and normals of a bent curve cross on its
	 * inner side, where the fluorescent lamps are.
	 */
	double u0, v0, u1, v1, x, y;
	evalLocus(mired - kTangentSpan, u0, v0, x, y);
	evalLocus(mired + kTangentSpan, u1, v1, x, y);
	const double chord = std::max(std::hypot(u1 - u0, v1 - v0), 1e-9);
	nd.tu = (u1 - u0) / chord;
	nd.tv = (v1 - v0) / chord;
	/* turned clockwise: towards less red and less blue, green */
	nd.gu = nd.tv;
	nd.gv = -nd.tu;
	nd.speed = len;
	return nd;
}

void Model::point(float mired, float tint, float &u, float &v) const
{
	const Node nd = node(std::clamp(mired, table_.front().m, table_.back().m));
	u = nd.u + tint * nd.gu;
	v = nd.v + tint * nd.gv;
}

void Model::project(float u, float v, float &mired, float &tint) const
{
	const Node *best = &table_.front();
	float bestD = 1e9f;
	for (const Node &nd : table_) {
		const float d = (u - nd.u) * (u - nd.u) + (v - nd.v) * (v - nd.v);
		if (d < bestD) {
			bestD = d;
			best = &nd;
		}
	}

	/* then along the locus until the point is straight across from it */
	Node nd = *best;
	for (unsigned int i = 0; i < 6; i++) {
		const float along = (u - nd.u) * nd.tu + (v - nd.v) * nd.tv;
		const float step = std::clamp(along / nd.speed, -4.0f * kTableStep, 4.0f * kTableStep);
		nd = node(std::clamp(nd.m + step, table_.front().m, table_.back().m));
		if (std::abs(step) < 0.05f)
			break;
	}
	mired = nd.m;
	tint = (u - nd.u) * nd.gu + (v - nd.v) * nd.gv;
}

/* Flat from 2500 to 7500 K, a little less beyond */
float Model::baseWeight(float mired) const
{
	if (mired < 133.3f)
		return std::max(0.70f, 1.0f - 0.30f * (133.3f - mired) / 50.0f);
	if (mired > 400.0f)
		return std::max(0.70f, 1.0f - 0.30f * (mired - 400.0f) / 160.0f);
	return 1.0f;
}

/* Bright scenes are daylight, dim ones are lamps: a wide bell that never vetoes */
void Model::luxPrior(const Scene &scene, float &target, float &sigma, float &floor) const
{
	const LuxAnchor *a = kLuxAnchors;
	size_t n = sizeof(kLuxAnchors) / sizeof(kLuxAnchors[0]);
	if (!t_.luxAnchors.empty()) {
		a = t_.luxAnchors.data();
		n = t_.luxAnchors.size();
	}

	target = a[n - 1].mired;
	sigma = a[n - 1].sigma;
	floor = a[n - 1].floor;
	if (scene.luxIndex <= a[0].lux) {
		target = a[0].mired;
		sigma = a[0].sigma;
		floor = a[0].floor;
	} else {
		for (size_t i = 0; i + 1 < n; i++) {
			if (scene.luxIndex > a[i + 1].lux)
				continue;
			const float t = (scene.luxIndex - a[i].lux) / (a[i + 1].lux - a[i].lux);
			target = a[i].mired + t * (a[i + 1].mired - a[i].mired);
			sigma = a[i].sigma + t * (a[i + 1].sigma - a[i].sigma);
			floor = a[i].floor + t * (a[i + 1].floor - a[i].floor);
			break;
		}
	}
}

float Model::luxWeight(float mired, const Scene &scene) const
{
	if (!scene.luxValid)
		return 1.0f;

	float target, sigma, floor;
	luxPrior(scene, target, sigma, floor);
	const float dm = (mired - target) / sigma;
	return floor + (1.0f - floor) * std::exp(-0.5f * dm * dm);
}

/* The colour of light expected at this brightness, mireds */
float Model::luxTarget(const Scene &scene) const
{
	if (!scene.luxValid)
		return 1e6f / 4500.0f;

	float target, sigma, floor;
	luxPrior(scene, target, sigma, floor);
	return target;
}

/* The ambient colour sensor sees the scene too, so it is a hint, not the answer */
float Model::ambientWeight(float mired, const Scene &scene) const
{
	if (!scene.ambientValid || scene.ambientLux < 1.5f ||
	    scene.ambientKelvin < 1800.0f || scene.ambientKelvin > 12000.0f)
		return 1.0f;

	const float dm = (mired - 1e6f / scene.ambientKelvin) / t_.ambientSigma;
	return t_.ambientFloor + (1.0f - t_.ambientFloor) * std::exp(-0.5f * dm * dm);
}

/* 0 in daylight, 1 under lamps: how much tint an illuminant may have */
float Model::indoorness(const Scene &scene) const
{
	float indoor = scene.luxValid ? smoothstep(170.0f, 290.0f, scene.luxIndex) : 0.6f;

	/* thousands of lux reflected from the scene: no lamp does that */
	if (scene.ambientValid && scene.ambientLux >= 1.5f) {
		const float bright = smoothstep(std::log10(1500.0f), std::log10(6000.0f),
						std::log10(scene.ambientLux));
		indoor *= 1.0f - 0.85f * bright;
	}

	return indoor;
}

/*
 * Real lights sit on the locus or on its green side (fluorescent tubes, most
 * LEDs), never far on the magenta side, and daylight has no tint at all. The
 * stock fluorescent grey points are lamps that exist, so they keep a prior of
 * their own.
 */
float Model::tintWeight(float mired, float tint, float u, float v, float indoor) const
{
	float w;
	if (tint < 0.0f) {
		const float d = tint / t_.magentaSigma;
		w = std::exp(-0.5f * d * d);
	} else {
		float lamp = 1.0f;
		if (mired < kLampCold)
			lamp = std::clamp(1.0f - (kLampCold - mired) / kLampTaper, 0.0f, 1.0f);
		else if (mired > kLampWarm)
			lamp = std::clamp(1.0f - (mired - kLampWarm) / kLampTaper, 0.0f, 1.0f);
		const float sigma = t_.greenSigmaOutdoor +
				    lamp * indoor * (t_.greenSigmaIndoor - t_.greenSigmaOutdoor);
		const float d = tint / sigma;
		w = std::exp(-0.5f * d * d);
	}

	const float wf = kFluoOutdoor + indoor * (kFluoIndoor - kFluoOutdoor);
	for (const Fluo &f : fluo_) {
		const float d2 = (u - f.u) * (u - f.u) + (v - f.v) * (v - f.v);
		if (d2 < 9.0f * kFluoSigma * kFluoSigma)
			w = std::max(w, wf * std::exp(-0.5f * d2 / (kFluoSigma * kFluoSigma)));
	}

	return w;
}

float Model::prior(float mired, float tint, const Scene &scene) const
{
	float u, v;
	point(mired, tint, u, v);
	return baseWeight(mired) * luxWeight(mired, scene) * ambientWeight(mired, scene) *
	       tintWeight(mired, tint, u, v, indoorness(scene));
}

float Model::priorMired(const Scene &scene) const
{
	float best = 0.0f, bestM = 0.5f * (mMin_ + mMax_);
	for (float m = mMin_; m <= mMax_; m += kTableStep) {
		const float w = baseWeight(m) * luxWeight(m, scene) * ambientWeight(m, scene);
		if (w > best) {
			best = w;
			bestM = m;
		}
	}
	return bestM;
}

/*
 * The estimate. A candidate illuminant (colour temperature and tint) explains
 * as neutral the samples within about sigma of it; its score is that share of
 * the weight times its prior. The winner is refined to the centroid of its
 * neutral samples, inside its own grid cell. The confidence says how much the
 * tracker may trust it: little evidence, a close second explanation or a scene
 * of a single colour all lower it.
 */
Estimate Model::estimate(const std::vector<Sample> &samples, const Scene &scene) const
{
	Estimate e;
	if (!valid_)
		return e;

	double total = 0.0;
	for (const Sample &s : samples)
		total += s.w;
	if (!(total > 0.0))
		return e;
	const float norm = 1.0f / total;

	const float sigma = std::clamp(t_.sigma, 0.05f, 0.30f);
	const float inv2s2 = 1.0f / (2.0f * sigma * sigma);
	const float cutoff = 9.0f * sigma * sigma;	/* 3 sigma */
	const float indoor = indoorness(scene);

	/* log2 of each sample's green level, where it is known */
	std::vector<float> ly(samples.size(), 0.0f);
	bool haveY = false;
	for (size_t i = 0; i < samples.size(); i++) {
		if (samples[i].y > 0.0f) {
			ly[i] = std::log2(samples[i].y);
			haveY = true;
		}
	}
	const float core = 2.25f * sigma * sigma;	/* 1.5 sigma */
	const float reach = kBrightReach * kBrightReach;

	/*
	 * Share of the weight that is neutral under (u, v); *near: within 3
	 * sigma; *brighter: share that would outshine the white of (u, v).
	 */
	auto neutral = [&](float u, float v, float *near, float *brighter) {
		float acc = 0.0f, in = 0.0f, accY = 0.0f, accW = 0.0f, cu = 0.0f, cv = 0.0f;
		for (size_t i = 0; i < samples.size(); i++) {
			const Sample &s = samples[i];
			const float du = s.u - u, dv = s.v - v;
			const float d2 = du * du + dv * dv;
			if (d2 < cutoff) {
				const float w = s.w * std::exp(-d2 * inv2s2);
				acc += w;
				cu += w * du;
				cv += w * dv;
				in += s.w;
				if (s.y > 0.0f) {
					accY += w * s.y;
					accW += w;
				}
			}
		}
		if (near)
			*near = in * norm;
		if (brighter) {
			*brighter = 0.0f;
			if (haveY && accW > 0.0f) {
				const float white = std::log2(accY / accW);
				float over = 0.0f;
				for (size_t i = 0; i < samples.size(); i++) {
					const Sample &s = samples[i];
					if (!(s.y > 0.0f))
						continue;
					const float du = s.u - u, dv = s.v - v;
					const float d2 = du * du + dv * dv;
					if (d2 < core || d2 > reach)
						continue;
					/* its strongest channel after white balance */
					const float top = ly[i] + std::max(0.0f, std::max(du, dv));
					over += s.w * smoothstep(kBrightFrom, kBrightFull, top - white);
				}
				*brighter = over * norm;
			}
		}
		if (!(acc > 0.0f))
			return 0.0f;
		const float off = std::hypot(cu, cv) / (acc * sigma);
		return acc * norm * (1.0f - smoothstep(kPeakFull, kPeakNone, off));
	};

	struct Cand {
		float m, d, u, v, score;
	};
	std::vector<Cand> cands;
	cands.reserve(1024);
	const Cand *best = nullptr;
	const float target = luxTarget(scene);
	for (float m = mMin_; m <= mMax_ + 0.01f; m += kColStep) {
		const Node nd = node(m);
		const float wm = baseWeight(m) * luxWeight(m, scene) * ambientWeight(m, scene);
		const float lambda = kBrightLambda *
				     std::max(indoor, std::clamp((m - target) / kBrightWarmth, 0.0f, 1.0f));
		for (float d = dLo_; d <= dHi_ + 0.001f; d += kRowStep) {
			const float u = nd.u + d * nd.gu, v = nd.v + d * nd.gv;
			const float pr = wm * tintWeight(m, d, u, v, indoor);
			if (pr < 1e-3f)
				continue;
			float brighter = 0.0f;
			const float share = neutral(u, v, nullptr, lambda > 0.05f ? &brighter : nullptr);
			cands.push_back({ m, d, u, v, pr * share * std::exp(-lambda * brighter) });
		}
	}
	for (const Cand &c : cands)
		if (!best || c.score > best->score)
			best = &c;
	if (!best || !(best->score > 0.0f))
		return e;

	/* the best explanation that is a different one: over 2.5 sigma away */
	float second = 0.0f;
	const float apart = 6.25f * sigma * sigma;
	for (const Cand &c : cands) {
		const float du = c.u - best->u, dv = c.v - best->v;
		if (du * du + dv * dv > apart)
			second = std::max(second, c.score);
	}

	float u = best->u, v = best->v, m = best->m, d = best->d;
	for (unsigned int it = 0; it < 3; it++) {
		float ws = 0.0f, cu = 0.0f, cv = 0.0f;
		for (const Sample &s : samples) {
			const float du = s.u - u, dv = s.v - v;
			const float d2 = du * du + dv * dv;
			if (d2 < cutoff) {
				const float w = s.w * std::exp(-d2 * inv2s2);
				ws += w;
				cu += w * s.u;
				cv += w * s.v;
			}
		}
		if (!(ws > 0.0f))
			break;
		project(cu / ws, cv / ws, m, d);
		m = std::clamp(m, std::max(mMin_, best->m - kRefineMired),
			       std::min(mMax_, best->m + kRefineMired));
		d = std::clamp(d, std::max(dLo_, best->d - kRefineTint),
			       std::min(dHi_, best->d + kRefineTint));
		point(m, d, u, v);
	}

	float near = 0.0f;
	e.share = neutral(u, v, &near, &e.brighter);
	e.others = 1.0f - near;
	e.u = u;
	e.v = v;
	e.mired = m;
	e.tint = d;
	e.runnerUp = second / best->score;
	const float strength = e.share * std::min(1.0f, prior(m, d, scene) / kPriorFull);
	e.valid = strength >= kMinShare;

	const float evidence = smoothstep(kMinShare, kFullShare, strength);
	const float ambiguity = std::clamp((1.0f - e.runnerUp) / 0.5f, 0.2f, 1.0f);
	const float diversity = 0.35f + 0.65f * smoothstep(0.10f, 0.35f, e.others);
	e.confidence = e.valid ? evidence * ambiguity * diversity : 0.0f;

	return e;
}

void Model::gains(float u, float v, float &gainR, float &gainB) const
{
	float m, d;
	project(u, v, m, d);

	const float kelvin = 1e6f / m;
	const float strength = 1.0f - (1.0f - t_.strength) *
			       std::clamp((kAdaptFull - kelvin) / kAdaptSpan, 0.0f, 1.0f);

	/* what is left in the picture: part of the way from 5500 K to the light */
	float lu, lv, ru, rv;
	point(m, 0.0f, lu, lv);
	point(std::clamp(1e6f / kAdaptRef, mMin_, mMax_), 0.0f, ru, rv);
	const float eu = u - (1.0f - strength) * (lu - ru);
	const float ev = v - (1.0f - strength) * (lv - rv);

	gainR = std::clamp(std::exp2(-eu), kGainMin, kGainMax);
	gainB = std::clamp(std::exp2(-ev), kGainMin, kGainMax);
}

bool Engine::init(const Tuning &tuning)
{
	reset();
	return model_.init(tuning);
}

void Engine::reset()
{
	tracking_ = false;
	suspect_ = 0;
	p_ = kPMax;
	haveLux_ = false;
	haveAmbient_ = false;
}

Output Engine::output(float u, float v) const
{
	Output o;
	float m;
	o.u = u;
	o.v = v;
	model_.project(u, v, m, o.tint);
	o.kelvin = 1e6f / m;
	model_.gains(u, v, o.gainR, o.gainB);
	return o;
}

Output Engine::start(float kelvin) const
{
	if (!model_.valid())
		return Output{};

	float u, v;
	model_.point(std::clamp(1e6f / kelvin, model_.miredMin(), model_.miredMax()), 0.0f, u, v);
	return output(u, v);
}

/*
 * One run. The state is the illuminant (u, v) with one variance p: it grows by
 * kQ each run (light drifts) and jumps when the exposure or the ambient sensor
 * says the scene changed. An estimate of confidence q is a measurement with
 * variance kR0 / q^2, so the gain p / (p + r) is about a half per run for a
 * sure estimate, a tenth for a doubtful one, and one for the first.
 */
Output Engine::step(const std::vector<Sample> &samples, const Scene &scene)
{
	if (!model_.valid())
		return Output{};

	const Estimate e = model_.estimate(samples, scene);

	bool changed = false;
	if (scene.luxValid) {
		if (haveLux_ && std::abs(scene.luxIndex - lastLux_) >= kLuxChange)
			changed = true;
		if (!haveLux_ || changed)
			lastLux_ = scene.luxIndex;
		haveLux_ = true;
	}
	if (scene.ambientValid && scene.ambientKelvin > 0.0f) {
		const float am = 1e6f / scene.ambientKelvin;
		const bool moved = haveAmbient_ && std::abs(am - lastAmbientMired_) >= kAmbientChange;
		if (!haveAmbient_ || moved)
			lastAmbientMired_ = am;
		changed |= moved;
		haveAmbient_ = true;
	}
	if (changed)
		p_ = std::max(p_, kPChange);

	/*
	 * The estimate jumped but neither the exposure nor the ambient sensor
	 * moved: the camera turned to something else (a wall, a face) under the
	 * same light. Trust it little at first, fully once it has held for
	 * kSuspectRuns.
	 */
	float trust = 1.0f;
	if (tracking_ && e.valid && !changed) {
		const float step = std::hypot(e.u - u_, e.v - v_);
		if (step > kSuspectStep)
			suspect_ = std::min(suspect_ + 1, kSuspectRuns);
		else if (step < kSuspectClear)
			suspect_ = 0;
		if (suspect_)
			trust = std::max(kSuspectFloor, static_cast<float>(suspect_) / kSuspectRuns);
	} else {
		suspect_ = 0;
	}

	float gain = 0.0f;
	if (e.valid && e.confidence * trust >= kMinConfidence) {
		const float q = e.confidence * trust;
		const float r = kR0 / (q * q);
		if (!tracking_) {
			u_ = e.u;
			v_ = e.v;
			p_ = std::min(r, kPMax);
			tracking_ = true;
			gain = 1.0f;
		} else {
			p_ = std::min(p_ + kQ, kPMax);
			gain = p_ / (p_ + r);
			u_ += gain * (e.u - u_);
			v_ += gain * (e.v - v_);
			p_ *= 1.0f - gain;
		}
	} else if (tracking_) {
		p_ = std::min(p_ + kQ, kPMax);
	}

	Output o;
	if (tracking_) {
		o = output(u_, v_);
		o.valid = true;
	} else {
		/* nothing neutral seen yet: the most likely light for this scene */
		float u, v;
		model_.point(model_.priorMired(scene), 0.0f, u, v);
		o = output(u, v);
	}
	o.last = e;
	o.kalmanGain = gain;
	return o;
}

void samplesFromHistogram(const uint32_t *hist, const float *sumU, const float *sumV,
			  const float *sumY, unsigned int n, float min, float step,
			  std::vector<Sample> &out)
{
	out.clear();
	for (unsigned int y = 0; y < n; y++) {
		for (unsigned int x = 0; x < n; x++) {
			const unsigned int i = y * n + x;
			if (!hist[i])
				continue;
			const float w = hist[i];
			const float lo = min + x * step, lov = min + y * step;
			float u = lo + 0.5f * step, v = lov + 0.5f * step;
			if (sumU && sumV) {
				/* a centroid outside its bin means the sums are not there */
				const float cu = sumU[i] / w, cv = sumV[i] / w;
				if (cu >= lo - 0.01f && cu <= lo + step + 0.01f &&
				    cv >= lov - 0.01f && cv <= lov + step + 0.01f) {
					u = cu;
					v = cv;
				}
			}
			out.push_back({ u, v, w, sumY ? sumY[i] / w : 0.0f });
		}
	}
}

bool parseAmbient(const char *text, float &kelvin, float &lux)
{
	if (!text)
		return false;
	const char *c = std::strstr(text, "\"cct\"");
	const char *l = std::strstr(text, "\"lux\"");
	if (!c || !l)
		return false;
	c = std::strchr(c, ':');
	l = std::strchr(l, ':');
	if (!c || !l)
		return false;

	char *end = nullptr;
	const float k = std::strtof(c + 1, &end);
	if (end == c + 1)
		return false;
	const float x = std::strtof(l + 1, &end);
	if (end == l + 1)
		return false;
	if (!std::isfinite(k) || !std::isfinite(x) || x < 1.5f || k < 1800.0f || k > 12000.0f)
		return false;

	kelvin = k;
	lux = x;
	return true;
}

} /* namespace awbcore */
