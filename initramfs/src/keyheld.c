// SPDX-License-Identifier: MIT
// keyheld CODE: exit 0 if any input device reports key CODE (decimal, e.g.
// 114 = KEY_VOLUMEDOWN, 115 = KEY_VOLUMEUP) as held down right now.
#include <dirent.h>
#include <fcntl.h>
#include <linux/input.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <unistd.h>

int main(int argc, char **argv)
{
	unsigned char keys[KEY_MAX / 8 + 1];
	char path[64];
	struct dirent *e;
	DIR *d;
	int code;

	if (argc != 2 || (code = atoi(argv[1])) <= 0 || code > KEY_MAX)
		return 2;
	d = opendir("/dev/input");
	if (!d)
		return 1;
	while ((e = readdir(d))) {
		int fd;

		if (strncmp(e->d_name, "event", 5))
			continue;
		snprintf(path, sizeof(path), "/dev/input/%s", e->d_name);
		fd = open(path, O_RDONLY);
		if (fd < 0)
			continue;
		memset(keys, 0, sizeof(keys));
		if (ioctl(fd, EVIOCGKEY(sizeof(keys)), keys) >= 0 &&
		    (keys[code / 8] & (1 << (code % 8)))) {
			close(fd);
			return 0;
		}
		close(fd);
	}
	return 1;
}
