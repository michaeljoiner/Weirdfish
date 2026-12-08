// SPDX-License-Identifier: GPL-2.0
/*
 * ovaltine-ramprobe: how much of RAM survives a reset on this phone (board #119, probe B).
 *
 * The freezes end in a Gunyah watchdog warm reset, XBL then re-runs DDR init as a cold boot and stalls until a hard
 * reset. ramoops headers came back with bit flips both ways, even after clean reboots, so a persistent trace buffer
 * would be rejected by its own checks. Before designing a redundant in-RAM log, measure the error rate.
 *
 * Needs "reserve_mem=8M:4096:crumbs" on the command line (the region is kept out of the page allocator and, with
 * the same memory map, lands at the same physical address every boot; the address is printed).
 * At boot: compare the region with the pattern the previous boot wrote and print the result (also in
 * /sys/kernel/debug/ovaltine_ramprobe), then write the pattern again and clean it to the point of coherency, so it is
 * in DRAM rather than in the cache when the reset comes. The region is ordinary RAM in the linear map (memremap with
 * MEMREMAP_WC refuses system RAM: #183 warned at kernel/iomem.c:105 and the probe did not run).
 *
 * Pattern: 64-bit words, word i = splitmix64(i ^ SEED), roughly half ones, different in every word. A first boot (no
 * pattern yet) shows about 50% flips; anything well below that is data that survived.
 */
#include <linux/debugfs.h>
#include <linux/init.h>
#include <linux/io.h>
#include <linux/mm.h>
#include <linux/seq_file.h>
#include <linux/kernel.h>
#include <asm/cacheflush.h>

#define SEED 0x6f76616c74696e65ULL	/* "ovaltine" */
#define PAGE_WORDS (4096 / 8)

static phys_addr_t probe_start, probe_size;
static u64 words, flips01, flips10, bad_words, clean_pages, pages;
static u64 first_bad = ~0ULL;
static bool probed;

static u64 pattern(u64 i)
{
	u64 z = (i ^ SEED) + 0x9e3779b97f4a7c15ULL;

	z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
	z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
	return z ^ (z >> 31);
}

static int ramprobe_show(struct seq_file *m, void *v)
{
	if (!probed) {
		seq_puts(m, "no region (reserve_mem=8M:4096:crumbs missing)\n");
		return 0;
	}
	seq_printf(m, "region %pa size %pa\nwords %llu bad_words %llu flips_0to1 %llu flips_1to0 %llu\n"
		   "pages %llu clean_pages %llu first_bad_word %lld\nbit_error_rate %llu per million bits\n",
		   &probe_start, &probe_size, words, bad_words, flips01, flips10, pages, clean_pages,
		   first_bad == ~0ULL ? -1LL : (long long)first_bad,
		   words ? div64_u64((flips01 + flips10) * 1000000ULL, words * 64) : 0);
	return 0;
}
DEFINE_SHOW_ATTRIBUTE(ramprobe);

static int __init ramprobe_init(void)
{
	u64 *p, i;
	bool page_clean = true;

	if (!reserve_mem_find_by_name("crumbs", &probe_start, &probe_size))
		return 0;

	if (!pfn_valid(PHYS_PFN(probe_start)) || !pfn_valid(PHYS_PFN(probe_start + probe_size - 1))) {
		pr_err("ovaltine-ramprobe: %pa is not in the linear map\n", &probe_start);
		return 0;
	}
	p = phys_to_virt(probe_start);
	words = probe_size / 8;
	for (i = 0; i < words; i++) {
		u64 want = pattern(i), got = READ_ONCE(p[i]), diff = want ^ got;

		if (diff) {
			bad_words++;
			flips01 += hweight64(diff & got);
			flips10 += hweight64(diff & want);
			page_clean = false;
			if (first_bad == ~0ULL)
				first_bad = i;
		}
		if ((i + 1) % PAGE_WORDS == 0) {
			pages++;
			clean_pages += page_clean;
			page_clean = true;
		}
	}
	probed = true;
	pr_info("ovaltine-ramprobe: region %pa+%pa: %llu of %llu words bad, flips 0->1 %llu 1->0 %llu, %llu of %llu pages clean, %llu per million bits\n",
		&probe_start, &probe_size, bad_words, words, flips01, flips10, clean_pages, pages,
		div64_u64((flips01 + flips10) * 1000000ULL, words * 64));

	for (i = 0; i < words; i++)
		WRITE_ONCE(p[i], pattern(i));
	dcache_clean_poc((unsigned long)p, (unsigned long)p + probe_size);

	debugfs_create_file("ovaltine_ramprobe", 0444, NULL, NULL, &ramprobe_fops);
	return 0;
}
late_initcall(ramprobe_init);
