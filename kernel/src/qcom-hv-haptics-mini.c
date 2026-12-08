// SPDX-License-Identifier: GPL-2.0-only
/*
 * Qualcomm HV haptics (HAP520, PM8350B) driver for the OnePlus 10T.
 *
 * Register offsets and sequences follow the public downstream driver
 * drivers/input/misc/qcom-hv-haptics.c (CodeLinaro msm-5.10; the OnePlus
 * sm8475 tree adds the lra_cal attributes), HAP520 branch. This is a fresh,
 * much smaller implementation. See PLAN.md (section 10, driver v2) next to this file.
 *
 * One input device ("qcom-hv-haptics-mini") with real force feedback:
 *  - FF_RUMBLE: DIRECT_PLAY at VMAX (vmax_mv), amplitude from the magnitude,
 *    ended with the closed-loop brake (stock brake mode 1, pattern ff 3f 1f).
 *  - FF_PERIODIC + FF_CUSTOM: a FIFO effect, signed 8-bit samples played by
 *    the pattern engine at 8/16/24/32/44.1/48 kHz with VMAX = fifo_vmax_mv.
 *    custom_data (s16 array, custom_len elements):
 *      [0]  sample rate in units of 100 Hz (80, 160, 240, 320, 441, 480)
 *      [1..] one sample per element, -128..127
 *    magnitude (0..0x7fff) scales fifo_vmax_mv. replay.length is ignored:
 *    the samples define the length. The HAP520 FIFO holds 640 samples; longer
 *    effects are refilled while they play (fifo-empty IRQ when the DT gives
 *    it, otherwise a short sleep loop that runs only while the FIFO plays).
 *  - The LRA period: the factory calibration (written by userspace to
 *    lra_cal_cl_t_lra_us and lra_cal_rc_clk_cal_count, like stock), else the
 *    PMIC's boot-time auto-resonance calibration from the hap_cfg SDAM, else
 *    the DT value. rc_clk_cal_count drives manual RC clock calibration for
 *    FIFO playback, as downstream does.
 *
 * Safety: VMAX caps (max_vmax_mv for DIRECT_PLAY, fifo_max_vmax_mv for FIFO),
 * every DIRECT_PLAY bounded by max_ms, every FIFO play bounded by its sample
 * count plus a margin, stop on fault, remove, shutdown and suspend. The
 * driver refuses to bind unless HAP_CFG rev2 == 2 and HAP_PTN rev2 == 2.
 */

#include <linux/bitfield.h>
#include <linux/bits.h>
#include <linux/completion.h>
#include <linux/delay.h>
#include <linux/input.h>
#include <linux/interrupt.h>
#include <linux/kernel.h>
#include <linux/module.h>
#include <linux/mutex.h>
#include <linux/nvmem-consumer.h>
#include <linux/of.h>
#include <linux/platform_device.h>
#include <linux/pm.h>
#include <linux/regmap.h>
#include <linux/slab.h>
#include <linux/spinlock.h>
#include <linux/uaccess.h>
#include <linux/workqueue.h>

/* ---- HAP_CFG (reg[0], 0xf000 on pm8350b) ---- */
#define CFG_REVISION1		0x00
#define CFG_REVISION2		0x01	/* 2 on HAP520 */
#define CFG_STATUS_DATA_MSB	0x09
#define  AUTO_RES_CAL_DONE	BIT(5)
#define  TLRA_STS_MSB_MASK	GENMASK(4, 0)
#define  FIFO_FILL_MSB_MASK	GENMASK(1, 0)	/* HAP520 */
#define  FIFO_EMPTY_FLAG	BIT(6)
#define CFG_STATUS_DATA_LSB	0x0a
#define CFG_FAULT_STATUS	0x0c	/* b2 SC, b1 AUTORES_ERR, b0 HPWR_RDY */
#define  FAULT_SC		BIT(2)
#define  FAULT_HPWR_RDY		BIT(0)
#define CFG_EN_CTL		0x46
#define  HAPTICS_EN		BIT(7)
#define CFG_VMAX		0x48	/* mV / 50 */
#define  VMAX_STEP_MV		50
#define  CLAMPED_VMAX_MV	5000
#define CFG_DRV_WF_SEL		0x49
#define  DRV_WF_FMT		BIT(4)	/* 0 = 2's complement FIFO data */
#define  DRV_WF_SEL_MASK	GENMASK(1, 0)	/* 0 square, 1 sine */
#define CFG_SPMI_PLAY		0x4c
#define  PLAY_EN		BIT(7)
#define  BRAKE_EN		BIT(3)
#define  PAT_SRC_MASK		GENMASK(2, 0)
#define  PAT_SRC_FIFO		0
#define  PAT_SRC_DIRECT_PLAY	1
#define CFG_BRAKE_MODE_CFG	0x50
#define  BRAKE_MODE_MASK	GENMASK(7, 6)	/* 0 OL, 1 CL, 2 predict, 3 auto */
#define  BRAKE_SINE_GAIN_MASK	GENMASK(3, 2)
#define  BRAKE_WF_SEL_MASK	GENMASK(1, 0)
#define CFG_TLRA_OL_HIGH	0x5c	/* b3:0 = bits 11:8 of (T_LRA_us / 5) */
#define CFG_TLRA_OL_LOW		0x5d
#define  TLRA_STEP_US		5
#define  TLRA_MAX_US		20475
#define CFG_RC_CLK_CAL_COUNT_MSB 0x5e
#define CFG_RC_CLK_CAL_COUNT_LSB 0x5f
#define CFG_AUTORES_CFG		0x63
#define  AUTORES_EN		BIT(7)
#define CFG_FAULT_CLR		0x66
#define  FAULT_CLR_ALL		(BIT(2) | BIT(1) | BIT(0))
#define CFG_VSET_CFG		0x68
#define  FORCE_VREG_RDY		BIT(0)
#define CFG_MOD_STATUS_SEL	0x70
#define CFG_MOD_STATUS_XT	0x71
#define CFG_CAL_EN		0x72
#define  CAL_RC_CLK_MASK	GENMASK(3, 2)
#define  CAL_RC_CLK_DISABLED	0
#define  CAL_RC_CLK_AUTO	1
#define  CAL_RC_CLK_MANUAL	2

/* MOD_STATUS_XT:MOD_STATUS_SEL selectors for STATUS_DATA_MSB/LSB */
#define STS_CAL_TLRA_CL		0x0000
#define STS_LAST_GOOD_TLRA_CL	0x0003
#define STS_TLRA_CL_ERR		0x0004
#define STS_RNAT_RCAL_INT	0x0006
#define STS_FIFO_REAL_TIME	0x8005

/* ---- HAP_PTN (reg[1], 0xf100) ---- */
#define PTN_REVISION2		0x01	/* 2 on HAP520 */
#define PTN_FIFO_DIN_0		0x20	/* 4 bytes, burst written */
#define  FIFO_DIN_NUM		4
#define PTN_FIFO_PLAY_RATE	0x24
#define  FIFO_PLAY_RATE_MASK	GENMASK(3, 0)
#define PTN_DIRECT_PLAY		0x26	/* u8 amplitude, 0xff = full VMAX */
#define PTN_FIFO_EMPTY_CFG	0x2a
#define  EMPTY_THRESH_MASK	GENMASK(3, 0)
#define  EMPTY_THRESH_STEP	40	/* samples per LSB on HAP520 */
#define PTN_BRAKE_AMP		0x70	/* 8 samples */
#define  BRAKE_SAMPLES		8

/* FIFO play rate codes (enum s_period downstream) */
#define RATE_T_LRA		0
#define RATE_F_8KHZ		8

/* ---- HAP_HBST (reg[2], 0xf200) ---- */
#define HBST_REVISION1		0x00
#define HBST_STATUS4		0x0b
#define  BOOST_DTEST1		BIT(0)	/* boost busy */
#define HBST_HW_CTRL_FOLLOW	0x41
#define HBST_VREG_EN		0x46
#define  VREG_EN		BIT(7)
#define HBST_CLAMP		0x70
#define  CLAMP_5V		BIT(0)	/* charger firmware uses the boost */

/* hap_cfg SDAM (PMK8350 sdam@9d00): PBS trigger and boot calibration */
#define SDAM_PBS_ARG		0x42
#define  PBS_ARG_VREG_ON	1
#define  PBS_ARG_VREG_OFF	2
#define SDAM_HAP_STATUS_MSB	0x46	/* CAL_TLRA_CL_STS captured at boot */
#define SDAM_PBS_TRIG		0xe5
#define  PBS_TRIG_SET		1

#define FIFO_SIZE		640	/* HAP520 */
#define FIFO_INIT_FILL		320
#define FIFO_EMPTY_THRESH	280
#define MAX_FIFO_SAMPLES	8192
#define MAX_EFFECTS		16
#define BOOST_IDLE_OFF_MS	2000	/* downstream keeps hBoost 2 s after play */
#define HBOOST_WAIT_POLLS	100	/* x 200 us */

/* HAP520 with auto RC clock calibration (downstream SLEEP_CLK_32K_SCALE) */
#define CLK_SCALE_NUM		1024
#define CLK_SCALE_DEN		1000
#define AUTO_RES_AUTO_CAL_STEP_PS 813850ULL
#define SLEEP_CLK_CAL_DIVIDER	600ULL

static unsigned int max_vmax_mv = 3600;
module_param(max_vmax_mv, uint, 0444);
MODULE_PARM_DESC(max_vmax_mv, "Hard cap on DIRECT_PLAY VMAX in mV (default 3600)");

static unsigned int vmax_mv;
module_param(vmax_mv, uint, 0644);
MODULE_PARM_DESC(vmax_mv, "DIRECT_PLAY VMAX in mV (0 = DT qcom,vmax-mv), clamped to max_vmax_mv");

static unsigned int fifo_max_vmax_mv = 9100;
module_param(fifo_max_vmax_mv, uint, 0444);
MODULE_PARM_DESC(fifo_max_vmax_mv, "Hard cap on FIFO VMAX in mV (default 9100, the stock fifo-vmax)");

static unsigned int fifo_vmax_mv;
module_param(fifo_vmax_mv, uint, 0644);
MODULE_PARM_DESC(fifo_vmax_mv, "FIFO full-scale VMAX in mV (0 = DT qcom,fifo-vmax-mv), clamped to fifo_max_vmax_mv");

static unsigned int max_ms = 150;
module_param(max_ms, uint, 0644);
MODULE_PARM_DESC(max_ms, "Hard cap on one DIRECT_PLAY vibration in ms (default 150)");

static bool brake = true;
module_param(brake, bool, 0644);
MODULE_PARM_DESC(brake, "Brake after DIRECT_PLAY with the DT brake mode and pattern (default on)");

static bool use_pbs = true;
module_param(use_pbs, bool, 0444);
MODULE_PARM_DESC(use_pbs, "Keep hBoost on between plays through the SDAM PBS trigger");

static bool force_rdy;
module_param(force_rdy, bool, 0444);
MODULE_PARM_DESC(force_rdy, "Set FORCE_VREG_RDY while playing");

struct hap_effect {
	bool fifo;
	u16 length_ms;		/* DIRECT_PLAY */
	u16 magnitude;		/* rumble 0..0xffff; FIFO 0..0x7fff */
	u8 rate;		/* FIFO play rate code */
	u32 rate_hz;
	u32 nsamples;
	s8 *samples;
};

struct hv_haptics {
	struct device *dev;
	struct regmap *map;
	struct input_dev *input;
	struct nvmem_device *sdam;	/* optional, hap_cfg_sdam */
	struct nvmem_cell *cl_brake;	/* optional, hap_cl_brake */
	u16 cfg, ptn, hbst;
	int irq;			/* optional fifo-empty */

	u32 dt_t_lra_us;		/* DT nominal */
	u32 t_lra_us;			/* programmed open-loop period */
	u32 boot_cl_t_lra_us;		/* from the SDAM boot calibration */
	u32 cal_cl_t_lra_us;		/* factory value written by userspace */
	u16 rc_clk_cal_count;
	u32 dt_vmax_mv;
	u32 dt_fifo_vmax_mv;
	u8 drv_shape, brake_shape, brake_mode;
	u8 brake_pattern[BRAKE_SAMPLES];
	bool brake_valid;

	struct workqueue_struct *wq;
	struct mutex lock;		/* registers and effects */
	struct work_struct play_work;
	struct delayed_work stop_work;	/* DIRECT_PLAY length / hard cap */
	struct delayed_work boost_off_work;
	struct completion fifo_evt;

	spinlock_t req_lock;		/* playback() runs under event_lock */
	int req_id;
	bool req_on;
	atomic_t cancel;
	bool stopping;			/* teardown started: nothing re-arms a work (set under no lock, WRITE_ONCE) */

	int playing;			/* -1 idle, else PAT_SRC */
	bool boost_on;
	struct hap_effect effects[MAX_EFFECTS];
};

static int hap_read(struct hv_haptics *h, u16 base, u8 off, unsigned int *v)
{
	return regmap_read(h->map, base + off, v);
}

static int hap_write(struct hv_haptics *h, u16 base, u8 off, unsigned int v)
{
	return regmap_write(h->map, base + off, v);
}

static int hap_update(struct hv_haptics *h, u16 base, u8 off, u8 mask, u8 v)
{
	return regmap_update_bits(h->map, base + off, mask, v);
}

static int hap_status(struct hv_haptics *h, u16 sel, u8 data[2])
{
	int rc;

	rc = hap_write(h, h->cfg, CFG_MOD_STATUS_XT, sel >> 8);
	if (!rc)
		rc = hap_write(h, h->cfg, CFG_MOD_STATUS_SEL, sel & 0xff);
	if (!rc)
		rc = regmap_bulk_read(h->map, h->cfg + CFG_STATUS_DATA_MSB, data, 2);
	return rc;
}

static int hap_set_tlra(struct hv_haptics *h, u32 t_lra_us)
{
	unsigned int cal;
	u32 t = t_lra_us;
	int rc;

	rc = hap_read(h, h->cfg, CFG_CAL_EN, &cal);
	if (rc)
		return rc;
	if (FIELD_GET(CAL_RC_CLK_MASK, cal) == CAL_RC_CLK_AUTO)
		t = div_u64((u64)t * CLK_SCALE_NUM, CLK_SCALE_DEN);
	t /= TLRA_STEP_US;
	rc = hap_write(h, h->cfg, CFG_TLRA_OL_HIGH, (t >> 8) & 0xf);
	if (!rc)
		rc = hap_write(h, h->cfg, CFG_TLRA_OL_LOW, t & 0xff);
	if (!rc)
		h->t_lra_us = t_lra_us;
	return rc;
}

/* hBoost keep-on/off via PBS, downstream haptics_boost_vreg_enable() */
static void hap_boost_set(struct hv_haptics *h, bool on)
{
	u8 arg, trig = PBS_TRIG_SET;
	int rc;

	if (!use_pbs || !h->sdam || h->boost_on == on)
		return;

	arg = on ? PBS_ARG_VREG_ON : PBS_ARG_VREG_OFF;
	rc = nvmem_device_write(h->sdam, SDAM_PBS_ARG, 1, &arg);
	if (rc >= 0)
		rc = nvmem_device_write(h->sdam, SDAM_PBS_TRIG, 1, &trig);
	if (rc < 0) {
		dev_err(h->dev, "PBS hBoost %s failed: %d\n", on ? "on" : "off", rc);
		return;
	}
	h->boost_on = on;
}

/*
 * Before a play while hBoost is not held on: wait until it is in standby
 * (not mid-transition), downstream haptics_wait_hboost_ready().
 */
static void hap_wait_boost_ready(struct hv_haptics *h)
{
	unsigned int v;
	int i;

	if (h->boost_on)
		return;
	for (i = 0; i < HBOOST_WAIT_POLLS; i++) {
		if (!hap_read(h, h->hbst, HBST_VREG_EN, &v) && !(v & VREG_EN) &&
		    !hap_read(h, h->hbst, HBST_STATUS4, &v) && !(v & BOOST_DTEST1))
			return;
		usleep_range(200, 250);
	}
	dev_warn(h->dev, "hBoost busy for 20 ms, playing anyway\n");
}

/* Downstream TOGGLE_CAL_RC_CLK workaround: re-arm auto RC calibration. */
static void hap_toggle_rc_cal(struct hv_haptics *h)
{
	unsigned int cal;

	if (hap_read(h, h->cfg, CFG_CAL_EN, &cal) ||
	    FIELD_GET(CAL_RC_CLK_MASK, cal) != CAL_RC_CLK_AUTO)
		return;
	hap_update(h, h->cfg, CFG_CAL_EN, CAL_RC_CLK_MASK,
		   FIELD_PREP(CAL_RC_CLK_MASK, CAL_RC_CLK_DISABLED));
	hap_update(h, h->cfg, CFG_CAL_EN, CAL_RC_CLK_MASK,
		   FIELD_PREP(CAL_RC_CLK_MASK, CAL_RC_CLK_AUTO));
}

static u32 hap_clamp_vmax(struct hv_haptics *h, u32 mv, u32 cap)
{
	unsigned int v;

	mv = min(mv, cap);
	/* The charger firmware may hold the boost at 5 V. */
	if (!hap_read(h, h->hbst, HBST_CLAMP, &v) && (v & CLAMP_5V))
		mv = min_t(u32, mv, CLAMPED_VMAX_MV);
	return max_t(u32, mv, VMAX_STEP_MV);
}

static void hap_play_off_locked(struct hv_haptics *h)
{
	unsigned int fault = 0;
	u8 val;

	if (h->playing < 0)
		return;

	val = h->playing;
	if (h->playing == PAT_SRC_DIRECT_PLAY && brake && h->brake_valid)
		val |= BRAKE_EN;	/* PLAY_EN off, brake runs */
	hap_write(h, h->cfg, CFG_SPMI_PLAY, val);
	if (force_rdy)
		hap_update(h, h->cfg, CFG_VSET_CFG, FORCE_VREG_RDY, 0);

	if (h->playing == PAT_SRC_FIFO) {
		if (h->irq > 0)
			disable_irq(h->irq);
		hap_update(h, h->ptn, PTN_FIFO_PLAY_RATE, FIFO_PLAY_RATE_MASK, RATE_T_LRA);
		/* every mode but FIFO uses auto RC calibration */
		hap_update(h, h->cfg, CFG_CAL_EN, CAL_RC_CLK_MASK,
			   FIELD_PREP(CAL_RC_CLK_MASK, CAL_RC_CLK_AUTO));
	}

	hap_read(h, h->cfg, CFG_FAULT_STATUS, &fault);
	dev_dbg(h->dev, "stop src %d, fault status %#x\n", h->playing, fault);
	h->playing = -1;

	cancel_delayed_work(&h->stop_work);
	if (!h->stopping)
		mod_delayed_work(h->wq, &h->boost_off_work, msecs_to_jiffies(BOOST_IDLE_OFF_MS));
}

static void hap_kick_locked(struct hv_haptics *h, u8 src)
{
	u8 val = PLAY_EN | src;

	hap_write(h, h->cfg, CFG_FAULT_CLR, FAULT_CLR_ALL);
	if (h->boost_on)
		hap_toggle_rc_cal(h);
	if (force_rdy)
		hap_update(h, h->cfg, CFG_VSET_CFG, FORCE_VREG_RDY, FORCE_VREG_RDY);
	if (src == PAT_SRC_DIRECT_PLAY && brake && h->brake_valid)
		val |= BRAKE_EN;
	hap_write(h, h->cfg, CFG_SPMI_PLAY, val);
	h->playing = src;
	hap_boost_set(h, true);
}

static bool hap_fault_check(struct hv_haptics *h)
{
	unsigned int fault = 0;

	hap_read(h, h->cfg, CFG_FAULT_STATUS, &fault);
	if (fault & (FAULT_SC | FAULT_HPWR_RDY)) {
		dev_warn(h->dev, "fault %#x right after start, stopping\n", fault);
		hap_play_off_locked(h);
		return true;
	}
	return false;
}

static void hap_direct_play_locked(struct hv_haptics *h, struct hap_effect *e)
{
	unsigned int amp, vmax, ms;

	amp = max(1u, DIV_ROUND_UP((unsigned int)e->magnitude * 0xff, 0xffff));
	vmax = READ_ONCE(vmax_mv) ? READ_ONCE(vmax_mv) : h->dt_vmax_mv;
	vmax = hap_clamp_vmax(h, vmax, max_vmax_mv);

	cancel_delayed_work(&h->boost_off_work);
	hap_wait_boost_ready(h);
	hap_write(h, h->cfg, CFG_VMAX, vmax / VMAX_STEP_MV);
	hap_write(h, h->ptn, PTN_DIRECT_PLAY, amp);
	hap_update(h, h->cfg, CFG_AUTORES_CFG, AUTORES_EN, AUTORES_EN);
	hap_kick_locked(h, PAT_SRC_DIRECT_PLAY);

	ms = e->length_ms ? min_t(unsigned int, e->length_ms, max_ms) : max_ms;
	queue_delayed_work(h->wq, &h->stop_work, msecs_to_jiffies(ms));

	usleep_range(5000, 6000);
	if (!hap_fault_check(h))
		dev_dbg(h->dev, "direct play amp %#x vmax %u mV %u ms\n", amp, vmax, ms);
}

static int hap_fifo_fill(struct hv_haptics *h, u32 *fill, bool *empty)
{
	u8 d[2];
	int rc;

	rc = hap_status(h, STS_FIFO_REAL_TIME, d);
	if (rc)
		return rc;
	*fill = ((d[0] & FIFO_FILL_MSB_MASK) << 8) | d[1];
	*empty = d[0] & FIFO_EMPTY_FLAG;
	return 0;
}

/*
 * Burst-write samples 4 at a time. HAP520 must not mix 1-byte FIFO writes
 * with hardware reads (downstream), so the tail is padded with zeros.
 */
static int hap_fifo_write(struct hv_haptics *h, const s8 *s, u32 n)
{
	u8 b[FIFO_DIN_NUM];
	u32 i;
	int rc;

	for (i = 0; i < n; i += FIFO_DIN_NUM) {
		memset(b, 0, sizeof(b));
		memcpy(b, s + i, min_t(u32, FIFO_DIN_NUM, n - i));
		rc = regmap_bulk_write(h->map, h->ptn + PTN_FIFO_DIN_0, b, FIFO_DIN_NUM);
		if (rc)
			return rc;
	}
	return 0;
}

static void hap_fifo_wait(struct hv_haptics *h, u32 us)
{
	us = clamp_t(u32, us, 1000, 20000);
	if (h->irq > 0)
		wait_for_completion_timeout(&h->fifo_evt, usecs_to_jiffies(us) + 1);
	else
		usleep_range(us, us + 500);
}

static void hap_fifo_play_locked(struct hv_haptics *h, struct hap_effect *e)
{
	u32 vmax, written, n = e->nsamples, fill = 0, k;
	unsigned long deadline;
	bool empty = false;
	int rc;

	vmax = READ_ONCE(fifo_vmax_mv) ? READ_ONCE(fifo_vmax_mv) : h->dt_fifo_vmax_mv;
	vmax = div_u64((u64)vmax * e->magnitude, 0x7fff);
	vmax = hap_clamp_vmax(h, vmax, fifo_max_vmax_mv);

	cancel_delayed_work(&h->boost_off_work);
	hap_wait_boost_ready(h);

	/* Downstream TOGGLE_EN_TO_FLUSH_FIFO: a clean start for the FIFO. */
	usleep_range(100, 150);
	hap_write(h, h->cfg, CFG_EN_CTL, 0);
	usleep_range(100, 150);
	hap_write(h, h->cfg, CFG_EN_CTL, HAPTICS_EN);

	hap_update(h, h->cfg, CFG_AUTORES_CFG, AUTORES_EN, 0);
	hap_write(h, h->cfg, CFG_VMAX, vmax / VMAX_STEP_MV);
	hap_update(h, h->ptn, PTN_FIFO_PLAY_RATE, FIFO_PLAY_RATE_MASK, e->rate);
	if (h->rc_clk_cal_count) {
		hap_write(h, h->cfg, CFG_RC_CLK_CAL_COUNT_MSB, (h->rc_clk_cal_count >> 8) & 0x3);
		hap_write(h, h->cfg, CFG_RC_CLK_CAL_COUNT_LSB, h->rc_clk_cal_count & 0xff);
		hap_update(h, h->cfg, CFG_CAL_EN, CAL_RC_CLK_MASK,
			   FIELD_PREP(CAL_RC_CLK_MASK, CAL_RC_CLK_MANUAL));
	}

	written = min_t(u32, n, FIFO_INIT_FILL);
	if (written < n)
		written = round_down(written, FIFO_DIN_NUM);
	rc = hap_fifo_write(h, e->samples, written);
	if (rc) {
		dev_err(h->dev, "FIFO write failed: %d\n", rc);
		return;
	}
	hap_update(h, h->ptn, PTN_FIFO_EMPTY_CFG, EMPTY_THRESH_MASK,
		   written < n ? FIFO_EMPTY_THRESH / EMPTY_THRESH_STEP : 0);

	if (h->irq > 0) {
		reinit_completion(&h->fifo_evt);
		enable_irq(h->irq);
	}
	hap_kick_locked(h, PAT_SRC_FIFO);

	deadline = jiffies + usecs_to_jiffies(div_u64((u64)n * USEC_PER_SEC, e->rate_hz)) +
		   msecs_to_jiffies(100);

	while (!atomic_read(&h->cancel)) {
		if (written < n) {
			/* sleep until about the empty threshold */
			hap_fifo_wait(h, div_u64((u64)(FIFO_SIZE - FIFO_EMPTY_THRESH) *
						  USEC_PER_SEC, e->rate_hz) / 2);
			reinit_completion(&h->fifo_evt);
			if (hap_fifo_fill(h, &fill, &empty))
				break;
			k = min_t(u32, FIFO_SIZE - min_t(u32, fill, FIFO_SIZE), n - written);
			if (k < n - written)
				k = round_down(k, FIFO_DIN_NUM);
			if (k && hap_fifo_write(h, e->samples + written, k))
				break;
			written += k;
			if (written == n)
				hap_update(h, h->ptn, PTN_FIFO_EMPTY_CFG, EMPTY_THRESH_MASK, 0);
		} else {
			if (hap_fifo_fill(h, &fill, &empty))
				break;
			if (!fill)
				break;
			hap_fifo_wait(h, div_u64((u64)fill * USEC_PER_SEC, e->rate_hz) + 250);
			reinit_completion(&h->fifo_evt);
		}
		if (time_after(jiffies, deadline)) {
			dev_warn(h->dev, "FIFO play overran (%u/%u written, fill %u)\n",
				 written, n, fill);
			break;
		}
	}
	dev_dbg(h->dev, "FIFO %u samples at %u Hz, vmax %u mV%s\n", n, e->rate_hz, vmax,
		atomic_read(&h->cancel) ? ", cancelled" : "");
	hap_play_off_locked(h);
}

static void hap_play_work(struct work_struct *w)
{
	struct hv_haptics *h = container_of(w, struct hv_haptics, play_work);
	struct hap_effect *e;
	unsigned long flags;
	bool on;
	int id;

	spin_lock_irqsave(&h->req_lock, flags);
	id = h->req_id;
	on = h->req_on;
	atomic_set(&h->cancel, 0);
	spin_unlock_irqrestore(&h->req_lock, flags);

	mutex_lock(&h->lock);
	hap_play_off_locked(h);
	if (!h->stopping && on && id >= 0 && id < MAX_EFFECTS) {
		e = &h->effects[id];
		if (e->fifo && e->samples)
			hap_fifo_play_locked(h, e);
		else if (!e->fifo && e->magnitude)
			hap_direct_play_locked(h, e);
	}
	mutex_unlock(&h->lock);
}

static void hap_stop_work(struct work_struct *w)
{
	struct hv_haptics *h = container_of(to_delayed_work(w), struct hv_haptics, stop_work);

	mutex_lock(&h->lock);
	if (h->playing == PAT_SRC_DIRECT_PLAY)
		hap_play_off_locked(h);
	mutex_unlock(&h->lock);
}

static void hap_boost_off_work(struct work_struct *w)
{
	struct hv_haptics *h = container_of(to_delayed_work(w), struct hv_haptics,
					    boost_off_work);

	mutex_lock(&h->lock);
	if (h->playing < 0)
		hap_boost_set(h, false);
	mutex_unlock(&h->lock);
}

static irqreturn_t hap_fifo_irq(int irq, void *data)
{
	struct hv_haptics *h = data;

	complete(&h->fifo_evt);
	return IRQ_HANDLED;
}

/* ---- force feedback ops ---- */

static int hap_rate_code(int units, u32 *hz)
{
	static const struct { s16 units; u32 hz; u8 code; } r[] = {
		{ 80, 8000, 8 }, { 160, 16000, 9 }, { 240, 24000, 10 },
		{ 320, 32000, 11 }, { 441, 44100, 12 }, { 480, 48000, 13 },
	};
	int i;

	for (i = 0; i < ARRAY_SIZE(r); i++)
		if (r[i].units == units) {
			*hz = r[i].hz;
			return r[i].code;
		}
	return -EINVAL;
}

static int hap_upload(struct input_dev *dev, struct ff_effect *effect, struct ff_effect *old)
{
	struct hv_haptics *h = input_get_drvdata(dev);
	struct hap_effect ne = { };
	s16 *tmp;
	u32 i, n;
	int code;

	if (effect->id < 0 || effect->id >= MAX_EFFECTS)
		return -EINVAL;

	switch (effect->type) {
	case FF_RUMBLE:
		ne.length_ms = effect->replay.length;
		ne.magnitude = max(effect->u.rumble.strong_magnitude,
				   effect->u.rumble.weak_magnitude);
		break;
	case FF_PERIODIC:
		if (effect->u.periodic.waveform != FF_CUSTOM)
			return -EINVAL;
		n = effect->u.periodic.custom_len;
		if (n < 2 || n - 1 > MAX_FIFO_SAMPLES)
			return -EINVAL;
		tmp = memdup_array_user(effect->u.periodic.custom_data, n, sizeof(s16));
		if (IS_ERR(tmp))
			return PTR_ERR(tmp);
		code = hap_rate_code(tmp[0], &ne.rate_hz);
		if (code < 0) {
			kfree(tmp);
			return code;
		}
		ne.rate = code;
		ne.nsamples = n - 1;
		ne.samples = kmalloc(ne.nsamples, GFP_KERNEL);
		if (!ne.samples) {
			kfree(tmp);
			return -ENOMEM;
		}
		for (i = 0; i < ne.nsamples; i++)
			ne.samples[i] = clamp_t(s16, tmp[i + 1], -128, 127);
		kfree(tmp);
		ne.fifo = true;
		ne.magnitude = clamp_t(s16, effect->u.periodic.magnitude, 0, 0x7fff);
		break;
	default:
		return -EINVAL;
	}

	mutex_lock(&h->lock);
	kfree(h->effects[effect->id].samples);
	h->effects[effect->id] = ne;
	mutex_unlock(&h->lock);
	return 0;
}

/* Runs under dev->event_lock: record and defer. */
static int hap_playback(struct input_dev *dev, int effect_id, int value)
{
	struct hv_haptics *h = input_get_drvdata(dev);
	unsigned long flags;

	if (READ_ONCE(h->stopping))
		return 0;
	spin_lock_irqsave(&h->req_lock, flags);
	h->req_id = effect_id;
	h->req_on = value > 0;
	atomic_set(&h->cancel, 1);
	spin_unlock_irqrestore(&h->req_lock, flags);
	queue_work(h->wq, &h->play_work);
	return 0;
}

static int hap_erase(struct input_dev *dev, int effect_id)
{
	struct hv_haptics *h = input_get_drvdata(dev);

	if (effect_id < 0 || effect_id >= MAX_EFFECTS)
		return -EINVAL;

	atomic_set(&h->cancel, 1);
	mutex_lock(&h->lock);
	hap_play_off_locked(h);
	kfree(h->effects[effect_id].samples);
	memset(&h->effects[effect_id], 0, sizeof(h->effects[effect_id]));
	mutex_unlock(&h->lock);
	return 0;
}

/* ---- calibration ---- */

/*
 * LRA period from the PMIC's boot-time auto-resonance calibration (stored in
 * the hap_cfg SDAM at 0x46) and LAST_GOOD_TLRA_CL_STS, with auto RC clock
 * calibration: downstream haptics_get_closeloop_lra_period(in_boot), HAP520.
 */
static void hap_boot_cal(struct hv_haptics *h)
{
	u8 sd[2], lg[2], err[2];
	u32 cal_sts, last_good;
	u64 cl, cnt;

	if (!h->sdam || nvmem_device_read(h->sdam, SDAM_HAP_STATUS_MSB, 2, sd) != 2)
		return;
	if (hap_status(h, STS_LAST_GOOD_TLRA_CL, lg) || hap_status(h, STS_TLRA_CL_ERR, err))
		return;

	cal_sts = ((sd[0] & TLRA_STS_MSB_MASK) << 8) | sd[1];
	last_good = ((lg[0] & TLRA_STS_MSB_MASK) << 8) | lg[1];
	dev_info(h->dev, "boot cal: SDAM %02x %02x (done %d, CAL_TLRA_CL %u), LAST_GOOD %u, CL_ERR %u\n",
		 sd[0], sd[1], !!(sd[0] & AUTO_RES_CAL_DONE), cal_sts, last_good,
		 (u32)(((err[0] & TLRA_STS_MSB_MASK) << 8) | err[1]));
	if (!(sd[0] & AUTO_RES_CAL_DONE) || !cal_sts || !last_good)
		return;

	cl = div_u64((u64)last_good * last_good * AUTO_RES_AUTO_CAL_STEP_PS, cal_sts);
	cl = div_u64(cl, 1000000);
	if (!cl)
		return;
	cnt = SLEEP_CLK_CAL_DIVIDER * SLEEP_CLK_CAL_DIVIDER * cal_sts * cl;
	cnt = div_u64(div_u64(div_u64(cnt, last_good), 293), h->dt_t_lra_us);
	dev_info(h->dev, "boot cal: CL T_LRA %llu us, RC_CLK_CAL_COUNT %llu\n", cl, cnt);

	/* only trust it within 25% of the nominal period */
	if (cl * 4 < h->dt_t_lra_us * 3 || cl * 4 > h->dt_t_lra_us * 5)
		return;
	h->boot_cl_t_lra_us = cl;
	if (!h->rc_clk_cal_count && cnt && cnt < 0x400)
		h->rc_clk_cal_count = cnt;
}

/* Downstream haptics_store_cl_brake_settings(): RNAT/RCAL to SDAM for PBS. */
static void hap_store_cl_brake(struct hv_haptics *h)
{
	u8 d[2];
	int rc;

	if (!h->cl_brake || hap_status(h, STS_RNAT_RCAL_INT, d))
		return;
	rc = nvmem_cell_write(h->cl_brake, &d[1], 1);
	dev_info(h->dev, "cl_brake: RNAT/RCAL %#x stored (%d)\n", d[1], rc);
}

static ssize_t lra_cal_cl_t_lra_us_show(struct device *dev, struct device_attribute *a, char *buf)
{
	struct hv_haptics *h = dev_get_drvdata(dev);

	return sysfs_emit(buf, "%u\n", h->cal_cl_t_lra_us);
}

static ssize_t lra_cal_cl_t_lra_us_store(struct device *dev, struct device_attribute *a,
					 const char *buf, size_t count)
{
	struct hv_haptics *h = dev_get_drvdata(dev);
	u32 v;
	int rc;

	rc = kstrtou32(buf, 0, &v);
	if (rc)
		return rc;
	/* 0 drops the factory value; otherwise within 25% of nominal */
	if (v && (v * 4 < h->dt_t_lra_us * 3 || v * 4 > h->dt_t_lra_us * 5))
		return -ERANGE;
	mutex_lock(&h->lock);
	h->cal_cl_t_lra_us = v;
	rc = hap_set_tlra(h, v ?: (h->boot_cl_t_lra_us ?: h->dt_t_lra_us));
	mutex_unlock(&h->lock);
	return rc ?: count;
}
static DEVICE_ATTR_RW(lra_cal_cl_t_lra_us);

static ssize_t lra_cal_rc_clk_cal_count_show(struct device *dev, struct device_attribute *a,
					     char *buf)
{
	struct hv_haptics *h = dev_get_drvdata(dev);

	return sysfs_emit(buf, "%u\n", h->rc_clk_cal_count);
}

static ssize_t lra_cal_rc_clk_cal_count_store(struct device *dev, struct device_attribute *a,
					      const char *buf, size_t count)
{
	struct hv_haptics *h = dev_get_drvdata(dev);
	u16 v;
	int rc;

	rc = kstrtou16(buf, 0, &v);
	if (rc)
		return rc;
	if (v > 0x3ff)
		return -ERANGE;
	mutex_lock(&h->lock);
	h->rc_clk_cal_count = v;
	mutex_unlock(&h->lock);
	return count;
}
static DEVICE_ATTR_RW(lra_cal_rc_clk_cal_count);

static ssize_t t_lra_us_show(struct device *dev, struct device_attribute *a, char *buf)
{
	struct hv_haptics *h = dev_get_drvdata(dev);

	return sysfs_emit(buf, "%u\n", h->t_lra_us);
}
static DEVICE_ATTR_RO(t_lra_us);

static ssize_t boot_cl_t_lra_us_show(struct device *dev, struct device_attribute *a, char *buf)
{
	struct hv_haptics *h = dev_get_drvdata(dev);

	return sysfs_emit(buf, "%u\n", h->boot_cl_t_lra_us);
}
static DEVICE_ATTR_RO(boot_cl_t_lra_us);

static struct attribute *hap_attrs[] = {
	&dev_attr_lra_cal_cl_t_lra_us.attr,
	&dev_attr_lra_cal_rc_clk_cal_count.attr,
	&dev_attr_t_lra_us.attr,
	&dev_attr_boot_cl_t_lra_us.attr,
	NULL
};
ATTRIBUTE_GROUPS(hap);

/* ---- probe ---- */

static void hap_parse_dt(struct hv_haptics *h, struct device_node *np)
{
	static const u8 stock_brake[] = { 0xff, 0x3f, 0x1f };
	u32 v;
	int n;

	h->dt_vmax_mv = 1280;
	of_property_read_u32(np, "qcom,vmax-mv", &h->dt_vmax_mv);
	h->dt_fifo_vmax_mv = 3600;	/* the DT preset effect level if the DT has none */
	of_property_read_u32(np, "qcom,fifo-vmax-mv", &h->dt_fifo_vmax_mv);

	v = 1;
	of_property_read_u32(np, "qcom,drv-sig-shape", &v);
	h->drv_shape = v & DRV_WF_SEL_MASK;
	v = 1;
	of_property_read_u32(np, "qcom,brake-sig-shape", &v);
	h->brake_shape = v & BRAKE_WF_SEL_MASK;

	/* Stock: closed-loop brake, pattern ff 3f 1f (live.dts qcom,hv-haptics@f000). */
	v = 1;
	of_property_read_u32(np, "qcom,brake-mode", &v);
	h->brake_mode = v & 3;
	n = of_property_count_u8_elems(np, "qcom,brake-pattern");
	if (n > 0 && n <= BRAKE_SAMPLES)
		of_property_read_u8_array(np, "qcom,brake-pattern", h->brake_pattern, n);
	else
		memcpy(h->brake_pattern, stock_brake, sizeof(stock_brake));
	/* OL/CL brake needs a non-zero pattern; predictive/auto do not */
	h->brake_valid = h->brake_mode >= 2 || memchr_inv(h->brake_pattern, 0, BRAKE_SAMPLES);
}

static int hap_hw_init(struct hv_haptics *h)
{
	unsigned int cfg_rev1, cfg_rev2, ptn_rev2, hb_rev1, v;
	int rc;

	rc = hap_read(h, h->cfg, CFG_REVISION1, &cfg_rev1);
	if (!rc)
		rc = hap_read(h, h->cfg, CFG_REVISION2, &cfg_rev2);
	if (!rc)
		rc = hap_read(h, h->ptn, PTN_REVISION2, &ptn_rev2);
	if (rc)
		return dev_err_probe(h->dev, rc, "cannot read revision\n");

	hap_read(h, h->hbst, HBST_REVISION1, &hb_rev1);
	dev_info(h->dev, "HAP_CFG rev %u.%u, HAP_PTN rev2 %u, HBST rev1 %u\n",
		 cfg_rev1, cfg_rev2, ptn_rev2, hb_rev1);
	if (cfg_rev2 != 2 || ptn_rev2 != 2)
		return dev_err_probe(h->dev, -EOPNOTSUPP,
				     "not a HAP520 (cfg rev2 %u, ptn rev2 %u)\n",
				     cfg_rev2, ptn_rev2);

	hap_read(h, h->hbst, HBST_CLAMP, &v);
	dev_info(h->dev, "hBoost CLAMP %#x\n", v);

	/* stop anything a previous owner left playing */
	hap_update(h, h->cfg, CFG_SPMI_PLAY, PLAY_EN, 0);

	rc = hap_write(h, h->cfg, CFG_EN_CTL, HAPTICS_EN);
	if (!rc)	/* drive shape, 2's complement FIFO data */
		rc = hap_update(h, h->cfg, CFG_DRV_WF_SEL, DRV_WF_SEL_MASK | DRV_WF_FMT,
				h->drv_shape);
	if (!rc)
		rc = hap_update(h, h->cfg, CFG_BRAKE_MODE_CFG,
				BRAKE_MODE_MASK | BRAKE_SINE_GAIN_MASK | BRAKE_WF_SEL_MASK,
				FIELD_PREP(BRAKE_MODE_MASK, h->brake_mode) |
				FIELD_PREP(BRAKE_WF_SEL_MASK, h->brake_shape));
	if (!rc)
		rc = regmap_bulk_write(h->map, h->ptn + PTN_BRAKE_AMP,
				       h->brake_mode <= 1 ? h->brake_pattern : (u8[BRAKE_SAMPLES]){},
				       BRAKE_SAMPLES);
	if (!rc)
		rc = hap_update(h, h->cfg, CFG_CAL_EN, CAL_RC_CLK_MASK,
				FIELD_PREP(CAL_RC_CLK_MASK, CAL_RC_CLK_AUTO));
	if (rc)
		return rc;

	hap_store_cl_brake(h);
	hap_boot_cal(h);
	rc = hap_set_tlra(h, h->boot_cl_t_lra_us ?: h->dt_t_lra_us);
	if (!rc)
		rc = hap_write(h, h->cfg, CFG_VMAX, h->dt_vmax_mv / VMAX_STEP_MV);
	return rc;
}

static void hap_destroy_wq(void *wq)
{
	destroy_workqueue(wq);
}

static void hap_teardown(void *data);

static int hap_probe(struct platform_device *pdev)
{
	struct device *dev = &pdev->dev;
	struct device_node *np = dev->of_node;
	struct hv_haptics *h;
	struct ff_device *ff;
	u32 base;
	int rc, i;

	h = devm_kzalloc(dev, sizeof(*h), GFP_KERNEL);
	if (!h)
		return -ENOMEM;
	h->dev = dev;
	h->playing = -1;
	h->req_id = -1;
	mutex_init(&h->lock);
	spin_lock_init(&h->req_lock);
	init_completion(&h->fifo_evt);
	INIT_WORK(&h->play_work, hap_play_work);
	INIT_DELAYED_WORK(&h->stop_work, hap_stop_work);
	INIT_DELAYED_WORK(&h->boost_off_work, hap_boost_off_work);
	platform_set_drvdata(pdev, h);

	h->map = dev_get_regmap(dev->parent, NULL);
	if (!h->map)
		return dev_err_probe(dev, -ENODEV, "no parent regmap\n");

	/* reg = <cfg>, <ptn>, <hbst>: single cell SPMI offsets */
	for (i = 0; i < 3; i++)
		if (of_property_read_u32_index(np, "reg", i, &base))
			return dev_err_probe(dev, -EINVAL, "need three reg entries\n");
	of_property_read_u32_index(np, "reg", 0, &base);
	h->cfg = base;
	of_property_read_u32_index(np, "reg", 1, &base);
	h->ptn = base;
	of_property_read_u32_index(np, "reg", 2, &base);
	h->hbst = base;

	if (of_property_read_u32(np, "qcom,lra-period-us", &h->dt_t_lra_us) ||
	    h->dt_t_lra_us < TLRA_STEP_US || h->dt_t_lra_us > TLRA_MAX_US)
		return dev_err_probe(dev, -EINVAL, "bad qcom,lra-period-us\n");
	hap_parse_dt(h, np);

	h->sdam = devm_nvmem_device_get(dev, "hap_cfg_sdam");
	if (IS_ERR(h->sdam)) {
		rc = PTR_ERR(h->sdam);
		if (rc == -EPROBE_DEFER)
			return rc;
		h->sdam = NULL;
	}
	h->cl_brake = devm_nvmem_cell_get(dev, "hap_cl_brake");
	if (IS_ERR(h->cl_brake)) {
		rc = PTR_ERR(h->cl_brake);
		if (rc == -EPROBE_DEFER)
			return rc;
		h->cl_brake = NULL;
	}

	h->wq = alloc_ordered_workqueue("hv-haptics", WQ_HIGHPRI);
	if (!h->wq)
		return -ENOMEM;
	rc = devm_add_action_or_reset(dev, hap_destroy_wq, h->wq);
	if (rc)
		return rc;

	rc = hap_hw_init(h);
	if (rc)
		return rc;

	h->irq = platform_get_irq_byname_optional(pdev, "fifo-empty");
	if (h->irq == -EPROBE_DEFER)
		return h->irq;
	if (h->irq > 0) {
		rc = devm_request_threaded_irq(dev, h->irq, NULL, hap_fifo_irq,
					       IRQF_ONESHOT | IRQF_NO_AUTOEN,
					       "hv-haptics-fifo-empty", h);
		if (rc)
			return dev_err_probe(dev, rc, "fifo-empty irq\n");
	}

	/* before the input device: devres runs it after the input device is gone */
	rc = devm_add_action_or_reset(dev, hap_teardown, h);
	if (rc)
		return rc;

	h->input = devm_input_allocate_device(dev);
	if (!h->input)
		return -ENOMEM;
	h->input->name = "qcom-hv-haptics-mini";
	h->input->id.bustype = BUS_HOST;
	input_set_drvdata(h->input, h);
	input_set_capability(h->input, EV_FF, FF_RUMBLE);
	input_set_capability(h->input, EV_FF, FF_PERIODIC);
	input_set_capability(h->input, EV_FF, FF_CUSTOM);

	rc = input_ff_create(h->input, MAX_EFFECTS);
	if (rc)
		return dev_err_probe(dev, rc, "ff create failed\n");
	ff = h->input->ff;
	ff->upload = hap_upload;
	ff->playback = hap_playback;
	ff->erase = hap_erase;

	rc = input_register_device(h->input);
	if (rc)
		return dev_err_probe(dev, rc, "input register failed\n");

	dev_info(dev, "ready: T_LRA %u us (DT %u), VMAX %u mV, FIFO VMAX %u mV, brake mode %u %*ph%s, fifo irq %s\n",
		 h->t_lra_us, h->dt_t_lra_us, h->dt_vmax_mv, h->dt_fifo_vmax_mv,
		 h->brake_mode, BRAKE_SAMPLES, h->brake_pattern,
		 h->brake_valid ? "" : " (off)", h->irq > 0 ? "yes" : "no");
	return 0;
}

/*
 * Stop playing and leave no work running (suspend, shutdown). The sync cancels
 * cannot run under h->lock (the works take it): stop the hardware under the
 * lock, cancel_*_sync (waits for a running work), then one more locked pass.
 */
static void hap_quiesce(struct hv_haptics *h)
{
	atomic_set(&h->cancel, 1);
	mutex_lock(&h->lock);
	hap_play_off_locked(h);
	mutex_unlock(&h->lock);

	cancel_work_sync(&h->play_work);
	cancel_delayed_work_sync(&h->stop_work);
	cancel_delayed_work_sync(&h->boost_off_work);

	mutex_lock(&h->lock);
	hap_play_off_locked(h);
	hap_boost_set(h, false);
	mutex_unlock(&h->lock);
}

/*
 * Teardown, a devm action registered before the input device (see probe): devres
 * runs it after the input device is unregistered (its ff flush and erase can
 * still call hap_playback/hap_erase until then) and before h and the workqueue
 * go. "stopping" keeps hap_play_off_locked from re-arming boost_off_work, and
 * boost_off_work is cancelled last. Same pattern as the stability lane's
 * kernel/drafts/resets/0006 for v1. A module swap on 2026-10-30 (14:27:46) left
 * a timer or work queued inside the freed struct and oopsed elsewhere seconds later.
 */
static void hap_teardown(void *data)
{
	struct hv_haptics *h = data;
	int i;

	WRITE_ONCE(h->stopping, true);
	cancel_work_sync(&h->play_work);
	cancel_delayed_work_sync(&h->stop_work);
	mutex_lock(&h->lock);
	hap_play_off_locked(h);
	hap_boost_set(h, false);
	mutex_unlock(&h->lock);
	cancel_delayed_work_sync(&h->boost_off_work);
	for (i = 0; i < MAX_EFFECTS; i++) {	/* erase already freed what the unregister flushed */
		kfree(h->effects[i].samples);
		h->effects[i].samples = NULL;
	}
}

static void hap_remove(struct platform_device *pdev)
{
	struct hv_haptics *h = platform_get_drvdata(pdev);

	/* Stop the motor now; the work teardown runs from devres (hap_teardown). */
	mutex_lock(&h->lock);
	hap_play_off_locked(h);
	mutex_unlock(&h->lock);
}

static void hap_shutdown(struct platform_device *pdev)
{
	hap_quiesce(platform_get_drvdata(pdev));
}

static int hap_suspend(struct device *dev)
{
	hap_quiesce(dev_get_drvdata(dev));
	return 0;
}

static DEFINE_SIMPLE_DEV_PM_OPS(hap_pm_ops, hap_suspend, NULL);

static const struct of_device_id hap_of_match[] = {
	{ .compatible = "qcom,pm8350b-haptics" },
	{ }
};
MODULE_DEVICE_TABLE(of, hap_of_match);

static struct platform_driver hap_driver = {
	.probe = hap_probe,
	.remove = hap_remove,
	.shutdown = hap_shutdown,
	.driver = {
		.name = "qcom-hv-haptics-mini",
		.of_match_table = hap_of_match,
		.dev_groups = hap_groups,
		.pm = pm_sleep_ptr(&hap_pm_ops),
	},
};
module_platform_driver(hap_driver);

MODULE_DESCRIPTION("Qualcomm HV haptics (HAP520/PM8350B) driver: direct play with closed-loop brake, FIFO effects");
MODULE_LICENSE("GPL");
