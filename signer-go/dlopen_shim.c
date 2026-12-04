// dlopen_shim.c —— 加载 Beacon 动态库并转发签名调用。
//
// macOS/Linux 用 dlopen/dlsym；Windows 用 LoadLibrary/GetProcAddress。
#include "dlopen_shim.h"

#include <string.h>

#ifdef _WIN32
#include <windows.h>
static HMODULE g_lib = NULL;
typedef int (*init_t)(const char *, const char *);
typedef int (*qimei_t)(char *, int);
typedef int (*uskey_t)(const char *, const char *, char *, int);
typedef void (*shutdown_t)(void);
static init_t p_init = NULL;
static qimei_t p_qimei = NULL;
static uskey_t p_uskey = NULL;
static shutdown_t p_shutdown = NULL;
static char g_err[512] = {0};
#else
#include <dlfcn.h>
#include <time.h>
#include <unistd.h>
static void *g_lib = NULL;
typedef int (*init_t)(const char *, const char *);
typedef int (*qimei_t)(char *, int);
typedef int (*uskey_t)(const char *, const char *, char *, int);
typedef void (*shutdown_t)(void);
static init_t p_init = NULL;
static qimei_t p_qimei = NULL;
static uskey_t p_uskey = NULL;
static shutdown_t p_shutdown = NULL;
#endif

int ms_init(const char *lib_path, const char *app_key, const char *app_version) {
  if (!lib_path || !app_key || !app_version) return -1;

#ifdef _WIN32
  g_lib = LoadLibraryA(lib_path);
  if (!g_lib) {
    snprintf(g_err, sizeof(g_err), "LoadLibrary failed: %lu", (unsigned long)GetLastError());
    return -1;
  }
  p_init = (init_t)GetProcAddress(g_lib, "beacon_init");
  p_qimei = (qimei_t)GetProcAddress(g_lib, "beacon_get_qimei");
  p_uskey = (uskey_t)GetProcAddress(g_lib, "beacon_get_uskey");
  p_shutdown = (shutdown_t)GetProcAddress(g_lib, "beacon_shutdown");
#else
  /* RTLD_GLOBAL：BeaconAPI_Base.framework 里的符号需要被后续查找看到 */
  g_lib = dlopen(lib_path, RTLD_NOW | RTLD_GLOBAL);
  if (!g_lib) return -1;
  p_init = (init_t)dlsym(g_lib, "beacon_init");
  p_qimei = (qimei_t)dlsym(g_lib, "beacon_get_qimei");
  p_uskey = (uskey_t)dlsym(g_lib, "beacon_get_uskey");
  p_shutdown = (shutdown_t)dlsym(g_lib, "beacon_shutdown");
#endif

  if (!p_init || !p_qimei || !p_uskey) return -2;
  return p_init(app_key, app_version);
}

int ms_qimei(char *buf, int size) {
  if (!p_qimei || !buf || size <= 0) return -1;
  memset(buf, 0, (size_t)size);
  return p_qimei(buf, size);
}

int ms_uskey(const char *business_id, const char *bus_info, char *buf, int size) {
  if (!p_uskey || !buf || size <= 0) return -1;
  memset(buf, 0, (size_t)size);
  return p_uskey(business_id, bus_info, buf, size);
}

void ms_shutdown(void) {
  if (p_shutdown) p_shutdown();
}

const char *ms_dlerror(void) {
#ifdef _WIN32
  return g_err;
#else
  const char *e = dlerror();
  return e ? e : "";
#endif
}

void sleepMs(int ms) {
#ifdef _WIN32
  Sleep((DWORD)ms);
#else
  struct timespec ts;
  ts.tv_sec = ms / 1000;
  ts.tv_nsec = (long)(ms % 1000) * 1000000L;
  nanosleep(&ts, NULL);
#endif
}
