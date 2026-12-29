// The imports through which Blood reaches JavaScript. `src/runtime/instance.js` implements them.
//
// They are declared in C so that they get a module name of their own, and so that a program that uses
// them also links on a computer, where `blood test` runs it with in-memory layers.

#include <stddef.h>
#include <stdint.h>

#ifdef __wasm__

// The number is the version of these signatures and of the encoding in `value.blood`.
#define IMPORT(name) __attribute__((import_module("workers-blood/1"), import_name(name)))

IMPORT("call")
int32_t import_call(uint32_t op, uint32_t target, const uint8_t *name, size_t name_len,
                    const uint8_t *args, size_t args_len, const uint8_t *payload,
                    size_t payload_len, uint32_t want);
IMPORT("wait") int32_t import_wait(void);
IMPORT("take") void import_take(uint8_t *out, size_t len);
IMPORT("release") void import_release(uint32_t ref);
IMPORT("now") double import_now(void);
IMPORT("random") void import_random(uint8_t *out, size_t len);
IMPORT("sleep") void import_sleep(double ms);

int32_t workers_blood_call(uint32_t op, uint32_t target, const uint8_t *name, size_t name_len,
                           const uint8_t *args, size_t args_len, const uint8_t *payload,
                           size_t payload_len, uint32_t want) {
    return import_call(op, target, name, name_len, args, args_len, payload, payload_len, want);
}

int32_t workers_blood_wait(void) { return import_wait(); }

void workers_blood_take(uint8_t *out, size_t len) { import_take(out, len); }

void workers_blood_release(uint32_t ref) { import_release(ref); }

// Where Blood notes why it trapped. The runtime reads it to say more than "unreachable".
extern const int32_t __blood_last_trap[4];

__attribute__((export_name("workers_blood_last_trap"))) const int32_t *workers_blood_last_trap(void) {
    return __blood_last_trap;
}

// `wasm32-unknown-unknown` has no libc. These are what `std.sys.Clock.Live` and `std.sys.Random.Live`
// call, so both work in a Worker as they are.

int32_t __wasi_clock_time_get(int32_t clock, uint64_t precision, uint64_t *ns) {
    (void)clock, (void)precision;
    // Whole milliseconds first: a double can't hold the nanoseconds since 1970.
    *ns = (uint64_t)import_now() * 1000000;
    return 0;
}

int32_t getentropy(uint8_t *out, size_t len) {
    import_random(out, len);
    return 0;
}

int32_t usleep(int32_t us) {
    import_sleep(us / 1000.0);
    return 0;
}

// Workers run in UTC.
int64_t localtime_r(const int64_t *t, int64_t tm[7]) {
    (void)t;
    for (int i = 0; i < 7; i++) tm[i] = 0;
    return 1;
}

#else

#include <stdio.h>
#include <stdlib.h>

static void outside_a_worker(void) {
    fputs("workers: `workers.Live` only works inside a Worker, which `npm run dev` starts. "
          "In a test, write `provide { workers.Memory }`.\n",
          stderr);
    abort();
}

int32_t workers_blood_call(uint32_t op, uint32_t target, const uint8_t *name, size_t name_len,
                           const uint8_t *args, size_t args_len, const uint8_t *payload,
                           size_t payload_len, uint32_t want) {
    (void)op, (void)target, (void)name, (void)name_len, (void)args, (void)args_len;
    (void)payload, (void)payload_len, (void)want;
    outside_a_worker();
    return 0;
}

int32_t workers_blood_wait(void) {
    outside_a_worker();
    return 0;
}

void workers_blood_take(uint8_t *out, size_t len) {
    (void)out, (void)len;
    outside_a_worker();
}

void workers_blood_release(uint32_t ref) {
    (void)ref;
    outside_a_worker();
}

#endif
