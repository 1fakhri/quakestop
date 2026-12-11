id: sensor-resource-manager-select
title: Stream Sensor Samples into a QNX 8.0 Resource Manager and Wake select() Readers Correctly
summary: Build a resource manager that turns a sensor stream into /dev/sensor/<name>, serve it from a fixed-priority thread pool, check permissions in io_open, and wake select() readers with iofunc_notify_trigger. Includes the one-argument mistake that leaves every select() reader asleep.
categories: Embedded Systems, Resource Managers
tags: intermediate
platforms: QEMU
published: 2026-12-11
status: draft
authors: Fakhri Habibi
feedback_link: https://github.com/qnx/codelabs/issues

# Stream Sensor Samples into a QNX 8.0 Resource Manager and Wake select() Readers Correctly

## Overview
Duration: 2:00

A sensor producer should not have to know who consumes its samples. On QNX the natural shape is a **resource manager**: one process owns `/dev/sensor/0`, the producer `write()`s readings into it, and any number of consumers `open()`, `select()` and `read()` it with plain POSIX calls.

We build that resource manager (`sensor_rm`), a writer and a `select()` reader. Along the way we hit an easy, hard-to-see mistake: if the writer's context is passed to the notification trigger, `select()` readers are **never woken**. In a real project (QuakeStop, an earthquake early-warning stopper) three `select()` readers received 0 of 300 packets on QNX 8.0 until one line changed. We reproduce the bug on purpose, then fix it.

### What you'll learn

Resource manager structure with `iofunc` and a ring buffer; how `iofunc_notify_trigger()` makes `select()` work and why the `_strict` variant with the writer's context does not; a `SCHED_FIFO` thread pool; permission checks in `io_open`.

### What you'll need

- QNX SDP 8.0 with a valid license, on a Linux or Windows host
- Basic C and a shell; `qemu-system-x86_64` and about 4 GB of disk for the QEMU image

The full code is in `code/` (`sensor_rm.c`, `writer.c`, `reader_select.c`, `sensor.h`, `Makefile`); excerpts below are abridged.

## Step 1: How the pieces fit
Duration: 3:00

A resource manager does three things: `dispatch_create()` makes the channel it receives on; `resmgr_attach()` registers a path (`/dev/sensor/0`) with tables of **connect functions** (`open`, `stat`) and **I/O functions** (`read`, `write`, `close`, `select`); a **thread pool** loops in `dispatch_block()` / `dispatch_handler()`.

The `iofunc` layer supplies a default for every handler, so we replace only what we need. We extend its per-device `iofunc_attr_t` and per-`open()` `iofunc_ocb_t` by making each the **first member** of our own struct. The device holds the ring and notify array; the OCB holds a per-reader `cursor` (and a parked `rcvid` for blocking reads):

```c
struct sensor_dev {
    iofunc_attr_t    attr;          /* must be first */
    iofunc_notify_t  notify[3];     /* select()/poll() arming: input, output, out-of-band */
    sensor_sample_t  ring[RING];    /* the last 64 samples */
    uint64_t         head;          /* sequence number of the next sample */
    ...
};
```

For `iofunc` to allocate the bigger OCB, `#define IOFUNC_OCB_T struct sensor_ocb` **before** `<sys/iofunc.h>` (and register `ocb_calloc` / `ocb_free`); also `#define THREAD_POOL_PARAM_T dispatch_context_t` for Step 6.

Each open starts its `cursor` at the current `head`, so **every reader sees every sample written after its own open()**: a broadcast stream, not a queue.

## Step 2: Build the code
Duration: 3:00

In a shell with the SDP environment loaded:

```bash
source ~/qnx800/qnxsdp-env.sh
cd codelab/code && make
```

Expect three `qcc -Vgcc_ntox86_64 -O2 -Wall -Wextra -o <prog> <prog>.c` lines (`sensor_rm`, `writer`, `reader_select`) and no warnings. The `-V` flag targets the QEMU image; for a Raspberry Pi 4 use `make TARGET=gcc_ntoaarch64le`.

## Step 3: The read and write handlers
Duration: 5:00

**Write** appends to the ring. The message carries only a header, so the payload is fetched with `resmgr_msgread()`, and the ring changes under `iofunc_attr_lock()` because the pool runs handlers concurrently. After storing the samples, `sensor_write` wakes parked readers and then notifies `select()` readers (Step 4).

**Read** returns one `sensor_sample_t` per call; a reader more than 64 samples behind skips to the oldest one still in the ring. With nothing to read, `O_NONBLOCK` gets `EAGAIN`; otherwise we park the client (`ocb->parked = 1; ocb->rcvid = ctp->rcvid;`) and return `_RESMGR_NOREPLY`. A later `write()` finds the parked reader and calls `MsgReply()`. An `unblock` handler answers a parked reader with `MsgError(rcvid, EINTR)` on a signal, so it never stays stuck.

## Step 4: select() and the trap
Duration: 8:00

`select()` and `poll()` both become one `_IO_NOTIFY` message. The **notify handler** reports which conditions are already true; if one the client asked for is, `iofunc_notify()` answers at once, otherwise it **arms** an entry in `notify[]`. The **write handler** then triggers the armed clients.

```c
if ((ocb->hdr.ioflag & _IO_FLAG_RD) && ocb->cursor < dev->head) trig |= _NOTIFY_COND_INPUT;
rc = iofunc_notify(ctp, msg, dev->notify, trig, NULL, NULL);
```

"Input ready" is **per descriptor** (`cursor < head`), not "ring non-empty". `close_ocb` calls `iofunc_notify_remove()` so a dead reader leaves nothing armed.

### The pitfall: passing the writer's context

Two trigger functions look interchangeable:

```c
iofunc_notify_trigger(dev->notify, n, IOFUNC_NOTIFY_INPUT);                 /* all armed readers */
iofunc_notify_trigger_strict(ctp, dev->notify, n, IOFUNC_NOTIFY_INPUT);     /* only ctp's descriptor */
```

`_strict` notifies only entries armed **through the descriptor `ctp` belongs to**. In `sensor_write`, `ctp` is the **writer's** message. The writer never calls `select()`, so nothing is armed through its descriptor and the trigger wakes nobody, with no error and no log line. Readers sit in `select()` until their timeout.

QuakeStop hit exactly this: the smoke test's `select()` readers got 0 of 300 packets. Consumers with a 50 to 100 ms timeout still got data, because each timeout re-armed `select()`, so the system **looked** fine, with polling jitter. The fix was one line:

```diff
-    if (accepted) iofunc_notify_trigger_strict(ctp, st->notify, 1, IOFUNC_NOTIFY_INPUT);
+    if (accepted) iofunc_notify_trigger(st->notify, 1, IOFUNC_NOTIFY_INPUT);
```

Afterwards all three readers got 300 of 300 packets, at about 0.2 ms p99 latency. Use `_strict` only when the descriptor that armed the notification is the one that caused the event.

In our code `make BUG=1` (defines `STRICT_BUG`) compiles the strict call in, so we can watch it fail in Step 7.

## Step 5: Permission checks in io_open
Duration: 3:00

`iofunc_open_default()` compares the caller to the mode bits (we use `0644`, owned by the writer uid). That is not enough: **root passes every mode check**, and the mode says nothing about how many writers there may be. So `sensor_open` adds its own rules before delegating:

```c
if (wants_write) {
    iofunc_client_info(ctp, 0, &ci);
    if (ci.cred.euid != g_writer_uid && ci.cred.euid != 0) return EACCES;
    if (dev->writer_open)                                  return EBUSY;
}
rc = iofunc_open_default(ctp, msg, &dev->attr, extra);
```

The caller's identity comes from the **message** (`iofunc_client_info`), never the resource manager's own uid. The real code holds one lock across the check and `writer_open = 1`, so two simultaneous openers cannot both win, and `close_ocb` clears the flag.

## Step 6: A thread pool at a fixed priority
Duration: 3:00

Handler latency is the latency of the pool's threads, so fix their priority. The key line makes pool-created threads use our `SCHED_FIFO` priority (default 50) instead of inheriting it from whichever thread asked for help:

```c
pthread_attr_setinheritsched(&pattr, PTHREAD_EXPLICIT_SCHED);  /* do NOT inherit from the creator */
pthread_attr_setschedpolicy(&pattr, SCHED_FIFO);
pthread_attr_setschedparam(&pattr, &sp);                       /* then pool.attr = &pattr; thread_pool_create() */
```

Raising priority needs privilege, so start `sensor_rm` as root. The `lo_water`, `hi_water`, `increment` and `maximum` pool settings are in `sensor_rm.c`.

## Step 7: Boot QNX 8.0 in QEMU, run it, see the bug
Duration: 15:00

Build a QEMU image with `mkqnximage`, installing your public key for root (`ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/qnx_codelab` makes one; on Windows press Enter twice if it prompts). Boot it, then in a second terminal copy the binaries over (`<ip>` comes from `--getip`) and log in:

```bash
mkdir -p ~/qnx-image && cd ~/qnx-image
mkqnximage --noprompt --force --build --type=qemu --arch=x86_64 \
    --ssh-ident=$HOME/.ssh/qnx_codelab.pub --hostname=sensor --cpu=2 --ram=1G
mkqnximage --run
# second terminal
mkqnximage --getip
scp -i ~/.ssh/qnx_codelab sensor_rm writer reader_select root@<ip>:/tmp/
ssh -i ~/.ssh/qnx_codelab root@<ip>
```

```
[[NEEDS REAL: output from a run on QNX 8.0 | lead]]
```

### Run the fixed build

Use three `ssh` sessions on the target. In shell 1 start the resource manager:

```bash
cd /tmp && ./sensor_rm -p 50 -w 1001 0
ls -l /dev/sensor ; pidin -p sensor_rm
```

```
[[NEEDS REAL: output from a run on QNX 8.0 | lead]]
```

It prints `sensor_rm: 1 device(s) under /dev/sensor, SCHED_FIFO 50, writer uid 1001`. Expect `/dev/sensor/0` as `crw-r--r--` owned by uid 1001, with pool threads at priority 50 `FIFO`.

In shell 2 start a `select()` reader (20 samples, 1000 ms timeout); in shell 3 send 20 readings (1000, 1010, ... 1190), one every 50 ms:

```bash
/tmp/reader_select /dev/sensor/0 20 1000      # shell 2
/tmp/writer /dev/sensor/0 20 50               # shell 3
```

```
[[NEEDS REAL: output from a run on QNX 8.0 | lead]]
```

Samples should arrive about 50 ms apart with sub-millisecond latency, ending `reader: 20 samples, <n> select() wake-ups, 0 late`: every sample woke `select()` by itself.

### Reproduce the bug

Stop `sensor_rm` (Ctrl-C), rebuild with the bug, copy it over, restart it and repeat the reader and writer:

```bash
make clean && make BUG=1 sensor_rm
scp -i ~/.ssh/qnx_codelab sensor_rm root@<ip>:/tmp/
```

The writing takes 1 second and the reader's timeout is 1000 ms, so the reader should sit in `select()` for the whole second, wake on its timeout, and find all 20 samples at once:

```
[[NEEDS REAL: output from a run on QNX 8.0 | lead]]
```

Every line should say `(found after select timeout)`, latencies spread from 0 to 1000 ms, summary `0 select() wake-ups, 20 late`. One argument different; rebuild without `BUG=1` to restore the fix.

### Check the permission rule

```bash
on -u 2000 /tmp/writer /dev/sensor/0 1 10     # a different uid: refused
on -u 1001 /tmp/writer /dev/sensor/0 1 10     # the configured writer uid: accepted
/tmp/writer /dev/sensor/0 1 10 &  /tmp/writer /dev/sensor/0 1 10    # second root writer while the first is open
```

```
[[NEEDS REAL: output from a run on QNX 8.0 | lead]]
```

The first should fail with `Permission denied` (`EACCES`), the second should work, and the overlapping writer should get `Device busy` (`EBUSY`).

## What we learned
Duration: 2:00

- Make `iofunc_attr_t` and `iofunc_ocb_t` the first member of your own structs; a per-descriptor cursor into a ring gives broadcast semantics.
- Arm in the `_IO_NOTIFY` handler with `iofunc_notify()`; wake in the write handler with `iofunc_notify_trigger(notify, n, IOFUNC_NOTIFY_INPUT)`. **Do not pass the writer's `ctp` to `iofunc_notify_trigger_strict()`**: it wakes only readers armed through the writer's own descriptor, which is nobody.
- Test `select()` with a timeout longer than your data interval and check the "late" count. A short timeout turns `select()` into a poll and hides the bug.
- Put checks that matter (who may write, how many writers) in `io_open`; the mode check lets root through.
- Fix the pool's priority with `PTHREAD_EXPLICIT_SCHED` and `SCHED_FIFO`. Next: `devctl()` health queries, `_NOTIFY_COND_OUTPUT` flow control, dropping root via `procmgr_ability()`.
