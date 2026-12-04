// ndi-tally: tells NDI cameras they're on program (red tally) or preview (green tally).
//
// A PTZOptics camera lights its red program tally only when an NDI receiver says so; its
// VISCA tally command only gives green. This helper opens a metadata-only NDI receiver for
// each camera (no video is pulled) and sets its tally. Camera Control (lib/ndi-tally.js)
// runs it and writes one line per change on stdin:
//
//     <camera address> <program 0|1> <preview 0|1>
//
// It finds each camera's NDI source by its address. Replies on stdout: "ok <address>",
// "nosource <address>", or "error <reason>".
//
// Loads the NDI runtime that NDI Tools installs, as Sources/NDIBridge/NDIBridge.c does
// (Churchfront Video, Apache 2.0). Build: cc -O2 -o ndi-tally ndi-tally.c

#include <dlfcn.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <pthread.h>
#include <unistd.h>

// Layouts as in the NDI SDK (Processing.NDI.*.h, versions 5 and 6).
typedef struct { const char *p_ndi_name; const char *p_url_address; } source_t;
typedef struct { bool show_local_sources; const char *p_groups; const char *p_extra_ips; } find_create_t;
typedef struct { source_t source_to_connect_to; int color_format; int bandwidth; bool allow_video_fields; const char *p_ndi_recv_name; } recv_create_v3_t;
typedef struct { bool on_program; bool on_preview; } tally_t;

static bool (*f_initialize)(void);
static void *(*f_find_create_v2)(const find_create_t *);
static bool (*f_find_wait)(void *, uint32_t);
static const source_t *(*f_find_sources)(void *, uint32_t *);
static void *(*f_recv_create_v3)(const recv_create_v3_t *);
static int (*f_recv_capture_v2)(void *, void *, void *, void *, uint32_t);
static bool (*f_recv_set_tally)(void *, const tally_t *);
static void (*f_recv_destroy)(void *);

#define MAX 16
typedef struct { char host[64]; char name[256]; void *recv; tally_t want; bool used; } cam_t;
static cam_t cams[MAX];
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static void *finder;

static const char *load(void) {
  const char *env = getenv("NDI_RUNTIME_DIR_V6") ? getenv("NDI_RUNTIME_DIR_V6") : getenv("NDI_RUNTIME_DIR_V5");
  static char envPath[1024];
  if (env) { snprintf(envPath, sizeof envPath, "%s/libndi.dylib", env); }
  const char *paths[] = {
    env ? envPath : NULL,
    "/usr/local/lib/libndi.dylib",
    "/Library/NDI SDK for Apple/lib/macOS/libndi.dylib",
    "/Library/Application Support/NewTek/NDI/libndi.dylib",
    "/Applications/NDI Tools/NDI Virtual Input.app/Contents/Frameworks/libndi.dylib",
    "/Library/NDI/libndi.dylib",
    "/Applications/NDI Scan Converter.app/Contents/Frameworks/libndi.dylib",
    "/Library/CoreMediaIO/Plug-Ins/DAL/NDIVideoOut.plugin/Contents/Frameworks/libndi.dylib",
    "/Applications/NDI Router.app/Contents/Frameworks/NTFramework.framework/Versions/A/Frameworks/libndi.dylib",
    "/Applications/NDI Video Monitor.app/Contents/Frameworks/libndi_advanced.dylib",
  };
  for (unsigned i = 0; i < sizeof paths / sizeof paths[0]; i++) {
    if (!paths[i]) continue;
    void *lib = dlopen(paths[i], RTLD_NOW | RTLD_LOCAL);
    if (!lib) continue;
    f_initialize = dlsym(lib, "NDIlib_initialize");
    f_find_create_v2 = dlsym(lib, "NDIlib_find_create_v2");
    f_find_wait = dlsym(lib, "NDIlib_find_wait_for_sources");
    f_find_sources = dlsym(lib, "NDIlib_find_get_current_sources");
    f_recv_create_v3 = dlsym(lib, "NDIlib_recv_create_v3");
    f_recv_capture_v2 = dlsym(lib, "NDIlib_recv_capture_v2");
    f_recv_set_tally = dlsym(lib, "NDIlib_recv_set_tally");
    f_recv_destroy = dlsym(lib, "NDIlib_recv_destroy");
    if (f_initialize && f_find_create_v2 && f_find_sources && f_recv_create_v3 && f_recv_capture_v2 && f_recv_set_tally && f_initialize()) return paths[i];
    dlclose(lib);
  }
  return NULL;
}

// The NDI source for a camera: its URL address starts with the camera's address.
static bool find_source(const char *host, char *name, size_t n) {
  uint32_t count = 0;
  const source_t *list = f_find_sources(finder, &count);
  size_t hl = strlen(host);
  for (uint32_t i = 0; i < count; i++) {
    const char *url = list[i].p_url_address;
    if (url && list[i].p_ndi_name && strncmp(url, host, hl) == 0 && (url[hl] == ':' || url[hl] == 0)) {
      snprintf(name, n, "%s", list[i].p_ndi_name);
      return true;
    }
  }
  return false;
}

// Keeps every receiver connected (re-sending tally) and finds sources that appear late.
static void *pump(void *arg) {
  (void)arg;
  for (;;) {
    if (finder) f_find_wait(finder, 1000); else sleep(1);
    pthread_mutex_lock(&lock);
    for (int i = 0; i < MAX; i++) {
      cam_t *c = &cams[i];
      if (!c->used) continue;
      if (!c->recv) {
        if (!find_source(c->host, c->name, sizeof c->name)) continue;
        recv_create_v3_t rc;
        memset(&rc, 0, sizeof rc);
        rc.source_to_connect_to.p_ndi_name = c->name;
        rc.color_format = 100;    // fastest
        rc.bandwidth = -10;       // metadata only: no video is pulled from the camera
        rc.p_ndi_recv_name = "Camera Control tally";
        c->recv = f_recv_create_v3(&rc);
        if (c->recv) { printf("ok %s %s\n", c->host, c->name); fflush(stdout); }
      }
      if (c->recv) {
        f_recv_set_tally(c->recv, &c->want);
        f_recv_capture_v2(c->recv, NULL, NULL, NULL, 0);
      }
    }
    pthread_mutex_unlock(&lock);
  }
  return NULL;
}

int main(void) {
  const char *from = load();
  if (!from) { printf("error no NDI runtime found (install NDI Tools)\n"); fflush(stdout); return 2; }
  printf("ready %s\n", from); fflush(stdout);
  find_create_t fc = { true, NULL, NULL };
  finder = f_find_create_v2(&fc);
  pthread_t t;
  pthread_create(&t, NULL, pump, NULL);

  char line[512];
  while (fgets(line, sizeof line, stdin)) {
    char host[64] = {0};
    int program = 0, preview = 0;
    if (sscanf(line, "%63s %d %d", host, &program, &preview) != 3) continue;
    for (char *p = host; *p; p++) if (!strchr("0123456789abcdefABCDEF.:-", *p)) { host[0] = 0; break; }
    if (!host[0]) continue;
    pthread_mutex_lock(&lock);
    cam_t *c = NULL;
    for (int i = 0; i < MAX && !c; i++) if (cams[i].used && strcmp(cams[i].host, host) == 0) c = &cams[i];
    for (int i = 0; i < MAX && !c; i++) if (!cams[i].used) { c = &cams[i]; memset(c, 0, sizeof *c); c->used = true; snprintf(c->host, sizeof c->host, "%s", host); }
    if (c) {
      c->want.on_program = program != 0;
      c->want.on_preview = preview != 0 && program == 0;
      if (c->recv) f_recv_set_tally(c->recv, &c->want);
      else { printf("nosource %s\n", host); fflush(stdout); }
    }
    pthread_mutex_unlock(&lock);
  }
  // Camera Control went away: clear every tally on the way out.
  pthread_mutex_lock(&lock);
  tally_t off = { false, false };
  for (int i = 0; i < MAX; i++) if (cams[i].recv) { f_recv_set_tally(cams[i].recv, &off); if (f_recv_destroy) f_recv_destroy(cams[i].recv); }
  return 0;
}
