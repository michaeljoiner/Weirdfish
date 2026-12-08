// SPDX-License-Identifier: MIT
// btrfs-snap SRC PARENT NAME: make a writable snapshot of subvolume SRC as
// PARENT/NAME. The initramfs uses it to roll the root back to the last
// snapshot that booted (no btrfs-progs in the initramfs).
#include <fcntl.h>
#include <linux/btrfs.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <unistd.h>

int main(int argc, char **argv)
{
	struct btrfs_ioctl_vol_args_v2 args;
	int src, parent;

	if (argc != 4 || strlen(argv[3]) >= BTRFS_SUBVOL_NAME_MAX || strchr(argv[3], '/')) {
		fprintf(stderr, "usage: btrfs-snap SRC PARENT NAME\n");
		return 2;
	}
	src = open(argv[1], O_RDONLY | O_DIRECTORY);
	parent = open(argv[2], O_RDONLY | O_DIRECTORY);
	if (src < 0 || parent < 0) {
		perror("open");
		return 1;
	}
	memset(&args, 0, sizeof(args));
	args.fd = src;
	strncpy(args.name, argv[3], BTRFS_SUBVOL_NAME_MAX);
	if (ioctl(parent, BTRFS_IOC_SNAP_CREATE_V2, &args) < 0) {
		perror("BTRFS_IOC_SNAP_CREATE_V2");
		return 1;
	}
	return 0;
}
