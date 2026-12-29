// N-API adapter. Build with the headers of the simulator's Node.
// Linux: cc -fPIC -shared -O2 -I.runtime/node/include/node training/pve_map.c -o training/runs/pve-20261228/pve_map.node
// Darwin: clang -O2 -bundle -undefined dynamic_lookup -I"$(dirname "$(which node)")/../include/node" training/pve_map.c -o training/runs/pve-20261228/pve_map.node
#include "node_api.h"
#if defined(__linux__) && defined(__x86_64__) && !__STDC_HOSTED__
// Cross compilation with Clang's freestanding headers and the host Linux linker.
extern void *mmap(void *, size_t, int, int, int, long);
extern int munmap(void *, size_t);
extern char *getenv(const char *);
extern long strtol(const char *, char **, int);
extern long lseek(int, long, int);
#define SEEK_END 2
#define PROT_READ 1
#define PROT_WRITE 2
#define MAP_SHARED 1
#define MAP_FAILED ((void *)-1)
#else
#include <sys/mman.h>
#include <stdlib.h>
#include <unistd.h>
#include <sys/stat.h>
#endif

enum { SLOT_SIZE = 65536 };

static void release_slot(napi_env env, void *ptr, void *hint) {
    munmap(ptr, SLOT_SIZE);
}

NAPI_MODULE_INIT() {
    const char *value = getenv("PVE_MAP_FD");
    char *end;
    long fd = value ? strtol(value, &end, 10) : -1;
    int valid = fd >= 3 && fd <= 2147483647 && !*end;
#if defined(__APPLE__)
    struct stat st;
    valid = valid && fstat(fd, &st) == 0 && st.st_size == SLOT_SIZE;
#else
    valid = valid && lseek(fd, 0, SEEK_END) == SLOT_SIZE;
#endif
    if (!valid) {
        napi_throw_error(env, NULL, "Invalid simulator slot");
        return NULL;
    }
    void *ptr = mmap(NULL, SLOT_SIZE, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (ptr == MAP_FAILED) {
        napi_throw_error(env, NULL, "Simulator mmap failed");
        return NULL;
    }
    napi_value buffer;
    if (napi_create_external_buffer(env, SLOT_SIZE, ptr, release_slot, NULL, &buffer) != napi_ok) {
        munmap(ptr, SLOT_SIZE);
        napi_throw_error(env, NULL, "Cannot create simulator slot buffer");
        return NULL;
    }
    return buffer;
}
