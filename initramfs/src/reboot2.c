// SPDX-License-Identifier: MIT
// reboot2 [reason]: sync and reboot with a reason string, e.g. "bootloader".
// busybox's reboot can't pass one, and ABL picks fastboot from it.
#include <linux/reboot.h>
#include <sys/syscall.h>
#include <unistd.h>

int main(int argc, char **argv)
{
	sync();
	return syscall(SYS_reboot, LINUX_REBOOT_MAGIC1, LINUX_REBOOT_MAGIC2,
		       LINUX_REBOOT_CMD_RESTART2, argc > 1 ? argv[1] : "");
}
