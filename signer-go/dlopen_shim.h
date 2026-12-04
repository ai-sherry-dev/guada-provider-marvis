// dlopen_shim.h / dlopen_shim.c —— 把 dlopen/dlsym 包一层，供 Go cgo 调用。
//
// 单独成文件是为了绕开 cgo 注释里的宏/类型限制，也方便 Windows 版替换实现。
#ifndef MARVIS_DLOPEN_SHIM_H
#define MARVIS_DLOPEN_SHIM_H

int  ms_init(const char *lib_path, const char *app_key, const char *app_version);
int  ms_qimei(char *buf, int size);
int  ms_uskey(const char *business_id, const char *bus_info, char *buf, int size);
void ms_shutdown(void);
const char *ms_dlerror(void);
void sleepMs(int ms);

#endif
