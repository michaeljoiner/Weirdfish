/* phone-cct: read calibrated ambient CCT (K), CIE xy, and lux from the rear TCS3408 spectral
 * sensor on Qualcomm SLPI via libssc (data_type = "rgb_rear").
 *
 * Usage:
 *   phone-cct --once    print one JSON reading and exit (timeout 2 s)
 *   phone-cct --watch   stream JSON lines (~2 Hz) until SIGTERM/SIGINT or stdout closes
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <signal.h>
#include <math.h>
#include <unistd.h>
#include <libssc/libssc.h>

static GMainLoop *g_loop = NULL;
static gboolean g_once = FALSE;
static gboolean g_got_one = FALSE;
static gint64 g_last_emit_us = 0;

static void on_sig(int sig) {
  (void)sig;
  if (g_loop) g_main_loop_quit(g_loop);
}

static gboolean on_timeout(gpointer ud) {
  (void)ud;
  if (g_loop) g_main_loop_quit(g_loop);
  return G_SOURCE_REMOVE;
}

static void on_report(GObject *client, guint64 uid_lo, guint64 uid_hi, guint32 msg_id,
                      const GByteArray *buf, gpointer ud) {
  (void)client; (void)uid_lo; (void)uid_hi; (void)msg_id; (void)ud;
  if (!buf || buf->len < 40) return;

  /* Locate packed float array (field 1, wire type 2 -> tag 0x0a) of 10 floats:
   * [0]=CCT(K), [1..5]=R,G,B,C,W, [6]=ir_ratio, [7]=cie_x, [8]=cie_y, [9]=lux */
  for (guint i = 0; i + 2 < buf->len; i++) {
    if (buf->data[i] == 0x0a && buf->data[i + 1] == 40 && i + 42 <= buf->len) {
      float f[10];
      memcpy(f, buf->data + i + 2, 40);
      float cct = f[0], cie_x = f[7], cie_y = f[8], lux = f[9];
      if (!isfinite(cct) || !isfinite(lux)) return;
      /* Wait for a non-zero valid reading if in --once mode */
      if (g_once && cct < 1000.f && lux < 0.5f) return;

      gint64 now = g_get_monotonic_time();
      if (!g_once && g_last_emit_us && (now - g_last_emit_us) < 400000) return;
      g_last_emit_us = now;

      if (printf("{\"cct\":%.1f,\"lux\":%.1f,\"x\":%.4f,\"y\":%.4f}\n", cct, lux, cie_x, cie_y) < 0 ||
          fflush(stdout) != 0) {
        if (g_loop) g_main_loop_quit(g_loop);
        return;
      }
      g_got_one = TRUE;
      if (g_once && g_loop) g_main_loop_quit(g_loop);
      return;
    }
  }
}

int main(int argc, char **argv) {
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--once") == 0) g_once = TRUE;
  }
  signal(SIGTERM, on_sig);
  signal(SIGINT, on_sig);
  signal(SIGPIPE, on_sig);

  setenv("SSC_LIGHT_DATA_TYPE", "rgb_rear", 1);
  GError *err = NULL;
  SSCSensorLight *s = ssc_sensor_light_new_sync(NULL, &err);
  if (!s) {
    fprintf(stderr, "phone-cct: sensor unavailable (%s)\n", err ? err->message : "null");
    if (err) g_error_free(err);
    return 1;
  }
  GObject *client = NULL;
  g_object_get(s, SSC_SENSOR_CLIENT, &client, NULL);
  if (client) g_signal_connect(client, "report", G_CALLBACK(on_report), NULL);

  if (!ssc_sensor_light_open_sync(s, NULL, &err)) {
    fprintf(stderr, "phone-cct: open failed (%s)\n", err ? err->message : "null");
    if (err) g_error_free(err);
    if (client) g_object_unref(client);
    g_object_unref(s);
    return 1;
  }

  g_loop = g_main_loop_new(NULL, FALSE);
  if (g_once) g_timeout_add_seconds(2, on_timeout, NULL);
  g_main_loop_run(g_loop);
  g_main_loop_unref(g_loop);
  g_loop = NULL;

  ssc_sensor_light_close_sync(s, NULL, NULL);
  if (client) g_object_unref(client);
  g_object_unref(s);
  return g_once && !g_got_one ? 2 : 0;
}
