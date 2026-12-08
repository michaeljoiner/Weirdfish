// SPDX-License-Identifier: GPL-2.0-only
/*
 * Bring-up aid for the OnePlus 10T: with no UART, no early console and a
 * reset within a second of boot, find how far the kernel gets by timing.
 *
 * ovaltine.hold=<level> busy-waits 15 s at that initcall level. If boot
 * reaches the level, the phone falls back to stock Android 15 s later than
 * usual; if it dies before, the timing doesn't change. Levels: early, core,
 * postcore, arch, subsys, fs, device, late. "all" holds 3 s at every level
 * (each reached level adds 3 s).
 */
#include <linux/delay.h>
#include <linux/init.h>
#include <linux/nmi.h>
#include <linux/printk.h>
#include <linux/sched/clock.h>
#include <linux/string.h>

static char hold_level[16] __initdata;

static int __init hold_setup(char *s)
{
	strscpy(hold_level, s, sizeof(hold_level));
	return 0;
}
early_param("ovaltine.hold", hold_setup);

static void __init hold_at(const char *level)
{
	unsigned int ms;

	if (!strcmp(hold_level, "all"))
		ms = 3000;
	else if (!strcmp(hold_level, level))
		ms = 15000;
	else
		return;

	pr_emerg("ovaltine: reached %s initcalls, holding %u ms\n", level, ms);
	/* chunks keep the soft-lockup detector quiet */
	while (ms >= 100) {
		mdelay(100);
		touch_softlockup_watchdog();
		touch_nmi_watchdog();
		ms -= 100;
	}
}

#define HOLD(lvl, initcall)					\
	static int __init ovaltine_hold_##lvl(void)		\
	{							\
		hold_at(#lvl);					\
		return 0;					\
	}							\
	initcall(ovaltine_hold_##lvl)

HOLD(early, early_initcall);
HOLD(core, core_initcall);
HOLD(postcore, postcore_initcall);
HOLD(arch, arch_initcall);
HOLD(subsys, subsys_initcall);
HOLD(fs, fs_initcall);
HOLD(device, device_initcall);
HOLD(late, late_initcall);
