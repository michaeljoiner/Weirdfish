// SPDX-License-Identifier: GPL-2.0-only
/*
 * OPLUS sensor devinfo publisher for mainline Linux.
 *
 * Parses the "oplus,sensor-devinfo" DT node and publishes a binary
 * description of the sensor hardware to the SLPI through SMEM item 130,
 * byte for byte compatible with the downstream OnePlus driver
 * (vendor/oplus/sensor/kernel/qcom/sensor/oplus_sensor_devinfo.c,
 * OnePlus 10T 5G OxygenOS 12.1 CPH2413_11_A.06 tree, commit a24e032e).
 *
 * Not ported: the /proc/sensor/* calibration nodes, the ldo-gpio handling,
 * the project-id based magnetometer table and the serial number based
 * close-pd condition. None of them touch the SMEM layout for this board.
 */

#include <linux/build_bug.h>
#include <linux/err.h>
#include <linux/kernel.h>
#include <linux/module.h>
#include <linux/of.h>
#include <linux/platform_device.h>
#include <linux/slab.h>
#include <linux/soc/qcom/smem.h>
#include <linux/stddef.h>
#include <linux/string.h>
#include <linux/types.h>

#define SMEM_SENSOR		130

#define REG_NUM			10
#define PARAMETER_NUM		25
#define FEATURE_NUM		10
#define SOURCE_NUM		3
#define ALGO_PARAMETER_NUM	15
#define ALGO_FEATURE_NUM	5
#define DEFAULT_CONFIG		0xff
#define SAR_MAX_CH_NUM		5
#define CLOSE_PD		1

enum sensor_id {
	OPLUS_ACCEL,
	OPLUS_GYRO,
	OPLUS_MAG,
	OPLUS_LIGHT,
	OPLUS_PROXIMITY,
	OPLUS_SAR,
	OPLUS_CCT,
	OPLUS_CCT_REAR,
	OPLUS_BAROMETER,
	OPLUS_SARS,
	OPLUS_LIGHT_REAR,
	SENSORS_NUM
};

enum sensor_algo_id {
	OPLUS_PICKUP_DETECT,
	OPLUS_LUX_AOD,
	OPLUS_TP_GESTURE,
	OPLUS_FP_DISPLAY,
	OPLUS_FREE_FALL,
	OPLUS_CAMERA_PROTECT,
	OPLUS_MAG_FUSION,
	OPLUS_MEASUREMENT,
	SENSOR_ALGO_NUM
};

/* All members are 32 bit ints, so the layout has no padding. */
struct sensor_feature {
	s32 reg[REG_NUM];
	s32 parameter[PARAMETER_NUM];
	s32 feature[FEATURE_NUM];
};

struct sensor_hw {
	u8 sensor_name;
	u8 bus_number;
	u8 direction;
	u8 irq_number;
	struct sensor_feature feature;
};

struct sensor_vector {
	s32 sensor_id;
	struct sensor_hw hw[SOURCE_NUM];
};

struct sensor_algorithm {
	s32 sensor_id;
	s32 parameter[ALGO_PARAMETER_NUM];
	s32 feature[ALGO_FEATURE_NUM];
};

struct sensor_info {
	s32 magic_num;
	struct sensor_vector s_vector[SENSORS_NUM];
	struct sensor_algorithm a_vector[SENSOR_ALGO_NUM];
};

static_assert(sizeof(struct sensor_feature) == 180);
static_assert(sizeof(struct sensor_hw) == 184);
static_assert(sizeof(struct sensor_vector) == 556);
static_assert(sizeof(struct sensor_algorithm) == 84);
static_assert(sizeof(struct sensor_info) == 6792);
static_assert(offsetof(struct sensor_info, s_vector) == 4);
static_assert(offsetof(struct sensor_info, a_vector) == 6120);
static_assert(offsetof(struct sensor_hw, feature) == 4);
static_assert(offsetof(struct sensor_feature, parameter) == 40);
static_assert(offsetof(struct sensor_feature, feature) == 140);
/* The downstream driver allocates ALIGN4(sizeof), which is the same. */
static_assert(sizeof(struct sensor_info) % 4 == 0);

static bool dry_run;
module_param(dry_run, bool, 0444);
MODULE_PARM_DESC(dry_run, "Parse the DT and log the result, do not touch SMEM");

static u32 rd(struct device_node *np, const char *name, u32 def, bool *found)
{
	u32 v;

	if (of_property_read_u32(np, name, &v)) {
		if (found)
			*found = false;
		return def;
	}
	if (found)
		*found = true;
	return v;
}

static void parse_common(struct sensor_hw *hw, struct device_node *np)
{
	hw->sensor_name = rd(np, "sensor-name", 0, NULL);
	hw->bus_number = rd(np, "bus-number", DEFAULT_CONFIG, NULL);
	hw->direction = rd(np, "sensor-direction", DEFAULT_CONFIG, NULL);
	hw->irq_number = rd(np, "irq-number", DEFAULT_CONFIG, NULL);
}

static void parse_mag(struct sensor_hw *hw, struct device_node *np)
{
	static const s32 soft_default[18] = {
		10000, 0, 0, 0, 0, 0, 0, 0, 10000, 0, 0, 0, 0, 0, 0, 0,
		10000, 0
	};
	u32 n;

	memcpy(&hw->feature.parameter[0], soft_default, sizeof(soft_default));

	if (of_property_read_u32(np, "parameter-number", &n)) {
		/* Downstream picks a per-project child here; keep defaults. */
		pr_info("oplus_sensor_devinfo: mag has no parameter-number, using defaults\n");
		return;
	}
	if (n > 0 && n < PARAMETER_NUM)
		of_property_read_u32_array(np, "soft-mag-parameter",
					   (u32 *)&hw->feature.parameter[0], n);
	else
		pr_info("oplus_sensor_devinfo: bad mag parameter-number %u\n", n);
}

static void parse_prox(struct sensor_hw *hw, struct device_node *np)
{
	static const char * const param[] = {
		"low_step", "high_step", "low_limit", "high_limit",
		"dirty_low_step", "dirty_high_step", "ps_dirty_limit",
		"ps_ir_limit", "ps_adjust_min", "ps_adjust_max",
		"sampling_count", "step_max", "step_min", "step_div",
		"anti_shake_delta", "dynamic_cali_max", "raw2offset_radio",
		"offset_max", "offset_range_min", "offset_range_max",
		"force_cali_limit", "cali_jitter_limit", "cal_offset_margin",
	};
	bool found;
	u32 v, n;
	int i;

	v = rd(np, "ps-type", 0, &found);
	if (found)
		hw->feature.feature[0] = v;
	v = rd(np, "ps_saturation", 0, &found);
	if (found)
		hw->feature.feature[1] = v;

	hw->feature.feature[2] = 0;
	if (rd(np, "is_need_close_pd", 0, NULL) == CLOSE_PD)
		hw->feature.feature[2] = CLOSE_PD;

	v = rd(np, "ps_factory_cali_max", 0, &found);
	if (found)
		hw->feature.feature[3] = v;

	for (i = 0; i < ARRAY_SIZE(param); i++) {
		v = rd(np, param[i], 0, &found);
		if (found)
			hw->feature.parameter[i] = v;
	}

	/*
	 * reg[0] holds the count, reg[1..] the pairs. Stock sets
	 * parameter-number = 0 on this board, so reg[] stays zero.
	 */
	if (!of_property_read_u32(np, "parameter-number", &n) &&
	    n > 0 && n < REG_NUM - 1) {
		hw->feature.reg[0] = n;
		of_property_read_u32_array(np, "sensor-reg",
					   (u32 *)&hw->feature.reg[1], n);
	} else {
		pr_info("oplus_sensor_devinfo: no alsps sensor reg list\n");
	}
}

static void parse_light(struct sensor_hw *hw, struct device_node *np)
{
	static const char * const als_feature[] = {
		"als-type", "is-unit-device", "is-als-dri", "als-factor",
		"is_als_initialed", "als_buffer_length", "normalization_value",
		"use_lb_algo", "para-matrix", "als_ratio_type",
	};
	static const char * const light_para[] = {
		"coef_a", "coef_b", "coef_c", "coef_d", "coef_e", "coef_ratio",
		"gold-reset-scale",
		"lcd_type", "linear_comp_scope", "linear_comp_intercept",
		"temp_lux", "coef", "bal_coef",
		"ir_coef_stage_0", "ir_coef_stage_1", "ir_coef_stage_2",
		"ir_coef_stage_3", "ir_coef_val_0", "ir_coef_val_1",
		"ir_coef_val_2", "ir_coef_val_3", "ir_coef_val_4",
		"lb-dbv-coefs-id", "light-cut",
	};
	bool found;
	u32 v;
	int i;

	for (i = 0; i < ARRAY_SIZE(als_feature); i++) {
		v = rd(np, als_feature[i], 0, &found);
		if (found)
			hw->feature.feature[i] = v;
		else if (!strcmp(als_feature[i], "normalization_value"))
			hw->feature.feature[i] = 1057;
		/* other missing entries stay 0 */
	}

	for (i = 0; i < ARRAY_SIZE(light_para); i++) {
		v = rd(np, light_para[i], 0, &found);
		if (found)
			hw->feature.parameter[i] = v;
		else if (!strcmp(light_para[i], "gold-reset-scale"))
			hw->feature.parameter[i] = 1001;
	}
}

static void parse_light_rear(struct sensor_hw *hw, struct device_node *np)
{
	bool found;
	u32 v = rd(np, "als-factor", 0, &found);

	if (found)
		hw->feature.feature[0] = v;
}

static void parse_sar(struct sensor_hw *hw, struct device_node *np)
{
	u32 n, v;
	int di = 0;

	if (!of_property_read_u32(np, "parameter-number", &n) &&
	    n > 0 && n < PARAMETER_NUM) {
		of_property_read_u32_array(np, "sensor-reg",
					   (u32 *)&hw->feature.parameter[0], n);
		di = n / 2;
	}

	/* Downstream indexes feature[] with the loop counter above. */
	if (!of_property_read_u32(np, "channel-num", &v) &&
	    v < SAR_MAX_CH_NUM && di < FEATURE_NUM)
		hw->feature.feature[di] = v;

	if (!of_property_read_u32(np, "is-dc-offset", &v) && v == 1) {
		static const s32 dc_default[SAR_MAX_CH_NUM * 2] = {
			0, 0, 0, 0, 0, 30000, 30000, 30000, 30000, 30000
		};

		/* Downstream copies only 10 bytes here, a bug; copy it all. */
		memcpy(&hw->feature.reg[0], dc_default, sizeof(dc_default));
		of_property_read_u32_array(np, "dc-offset",
					   (u32 *)&hw->feature.reg[0],
					   SAR_MAX_CH_NUM * 2);
	}
}

static void parse_down_sar(struct sensor_hw *hw, struct device_node *np)
{
	u32 n;

	if (!of_property_read_u32(np, "parameter-number", &n) &&
	    n > 0 && n < PARAMETER_NUM)
		of_property_read_u32_array(np, "sensor-reg",
					   (u32 *)&hw->feature.parameter[0], n);
}

static void parse_cct(struct sensor_hw *hw, struct device_node *np)
{
	static const char * const feature[] = {
		"decoupled-driver", "publish-sensors", "is-ch-dri",
		"timer-size", "fac-cali-sensor",
	};
	static const char * const para[] = {
		"para-matrix", "atime", "first-atime", "fac-cali-atime",
		"first-again", "fac-cali-again", "fd-time", "fac-cali-fd-time",
		"first-fd-gain", "fac-cali-fd-gain",
	};
	bool found;
	u32 v;
	int i;

	hw->feature.feature[0] = 1;	/* default: decoupled oplus_cct */

	for (i = 0; i < ARRAY_SIZE(feature); i++) {
		v = rd(np, feature[i], 0, &found);
		if (found)
			hw->feature.feature[i] = v;
	}
	for (i = 0; i < ARRAY_SIZE(para); i++) {
		v = rd(np, para[i], 0, &found);
		if (found)
			hw->feature.parameter[i] = v;
	}
}

static void parse_accel(struct sensor_hw *hw, struct device_node *np)
{
	bool found;
	u32 v;

	hw->feature.feature[0] = 0;	/* default: no s-ois */
	v = rd(np, "use-sois", 0, &found);
	if (found)
		hw->feature.feature[0] = v;
}

static void parse_physical(struct sensor_hw *hw, struct device_node *np)
{
	const char *n = np->name;

	if (!strncmp(n, "msensor", 7))
		parse_mag(hw, np);
	else if (!strncmp(n, "psensor", 7))
		parse_prox(hw, np);
	else if (!strncmp(n, "lsensor", 7))
		parse_light(hw, np);
	else if (!strncmp(n, "ssensor", 7))
		parse_sar(hw, np);
	else if (!strncmp(n, "cctsensor", 7) || !strncmp(n, "cctrsensor", 7))
		parse_cct(hw, np);
	else if (!strncmp(n, "sdsensor", 7))
		parse_down_sar(hw, np);
	else if (!strncmp(n, "lrsensor", 7))
		parse_light_rear(hw, np);
	else if (!strncmp(n, "gsensor", 7))
		parse_accel(hw, np);
}

static void parse_virtual(struct sensor_algorithm *a, struct device_node *np)
{
	const char *n = np->name;
	bool found;
	u32 v;

	if (!strncmp(n, "pickup", 6)) {
		v = rd(np, "is-need-prox", 0, &found);
		if (found)
			a->feature[0] = v;
		v = rd(np, "prox-type", 0, &found);
		if (found)
			a->parameter[0] = v;
	} else if (!strncmp(n, "lux_aod", 6)) {
		v = rd(np, "thrd-low", 0, &found);
		if (found)
			a->parameter[0] = v;
		v = rd(np, "thrd-high", 0, &found);
		if (found)
			a->parameter[1] = v;
		v = rd(np, "als-type", 0, &found);
		if (found)
			a->parameter[2] = v;
	} else if (!strncmp(n, "fp_display", 6)) {
		v = rd(np, "prox-type", 0, &found);
		if (found)
			a->parameter[0] = v;
	} else if (!strncmp(n, "mag_fusion", 10)) {
		v = rd(np, "fusion-type", 0, &found);
		if (found)
			a->feature[0] = v;
	} else if (!strncmp(n, "oplus_measurement", 17)) {
		v = rd(np, "acc-range", 0, &found);
		if (found)
			a->parameter[0] = v;
		v = rd(np, "gyro-range", 0, &found);
		if (found)
			a->parameter[1] = v;
	}
}

static void parse_dts(struct device *dev, struct sensor_info *chip)
{
	struct device_node *child;
	u32 type, idx;

	for_each_child_of_node(dev->of_node, child) {
		bool virt = of_property_read_bool(child, "is-virtual-sensor");

		if (of_property_read_u32(child, "sensor-type", &type) ||
		    type >= (virt ? SENSOR_ALGO_NUM : SENSORS_NUM)) {
			dev_info(dev, "%pOFn: bad sensor-type\n", child);
			continue;
		}

		if (virt) {
			chip->a_vector[type].sensor_id = type;
			parse_virtual(&chip->a_vector[type], child);
			continue;
		}

		chip->s_vector[type].sensor_id = type;
		if (of_property_read_u32(child, "sensor-index", &idx) ||
		    idx >= SOURCE_NUM) {
			dev_info(dev, "%pOFn: bad sensor-index\n", child);
			continue;
		}
		parse_common(&chip->s_vector[type].hw[idx], child);
		parse_physical(&chip->s_vector[type].hw[idx], child);
	}
}

static int oplus_devinfo_probe(struct platform_device *pdev)
{
	struct device *dev = &pdev->dev;
	struct sensor_info *chip;
	size_t size = 0;
	void *smem;
	int ret;

	chip = kzalloc(sizeof(*chip), GFP_KERNEL);
	if (!chip)
		return -ENOMEM;

	parse_dts(dev, chip);

	if (dry_run) {
		dev_info(dev, "dry run, %zu bytes parsed, SMEM untouched\n",
			 sizeof(*chip));
		goto out;
	}

	ret = qcom_smem_alloc(QCOM_SMEM_HOST_ANY, SMEM_SENSOR, sizeof(*chip));
	if (ret == -EPROBE_DEFER)
		goto err_free;
	if (ret && ret != -EEXIST) {
		dev_err(dev, "smem alloc of item %d failed: %d\n",
			SMEM_SENSOR, ret);
		goto err_free;
	}

	smem = qcom_smem_get(QCOM_SMEM_HOST_ANY, SMEM_SENSOR, &size);
	if (IS_ERR(smem)) {
		ret = PTR_ERR(smem);
		if (ret != -EPROBE_DEFER)
			dev_err(dev, "smem get of item %d failed: %d\n",
				SMEM_SENSOR, ret);
		goto err_free;
	}

	/* An existing item must be exactly ours (8 byte aligned by smem). */
	if (size < sizeof(*chip) || size > ALIGN(sizeof(*chip), 8)) {
		dev_err(dev, "smem item %d has size %zu, expected %zu, bailing\n",
			SMEM_SENSOR, size, sizeof(*chip));
		ret = -EINVAL;
		goto err_free;
	}

	memcpy(smem, chip, sizeof(*chip));
	dev_info(dev, "published %zu bytes to smem item %d\n",
		 sizeof(*chip), SMEM_SENSOR);
out:
	kfree(chip);
	return 0;

err_free:
	kfree(chip);
	return ret;
}

static const struct of_device_id oplus_devinfo_of_match[] = {
	{ .compatible = "oplus,sensor-devinfo" },
	{ }
};
MODULE_DEVICE_TABLE(of, oplus_devinfo_of_match);

static struct platform_driver oplus_devinfo_driver = {
	.probe = oplus_devinfo_probe,
	.driver = {
		.name = "oplus-sensor-devinfo",
		.of_match_table = oplus_devinfo_of_match,
	},
};
module_platform_driver(oplus_devinfo_driver);

MODULE_DESCRIPTION("OPLUS sensor devinfo SMEM publisher");
MODULE_LICENSE("GPL");
