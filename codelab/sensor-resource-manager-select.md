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
Duration: 3:00

A sensor producer (a seismometer feed, an IMU, a CAN gateway) should not have to know who consumes its samples. On QNX the natural shape is a **resource manager**: one process owns a path such as `/dev/sensor/0`, the producer `write()`s readings into it, and any number of consumers `open()`, `select()` and `read()` it with plain POSIX calls.

In this codelab we build that resource manager, called `sensor_rm`, together with a writer and a `select()` reader. Along the way we hit a mistake that is easy to make and hard to see: if the writer's context is passed to the notification trigger, `select()` readers are **never woken**. We saw this in a real project (QuakeStop, an earthquake early-warning stopper for industrial assets), where three `select()` readers received 0 of 300 packets on QNX 8.0 until we fixed one line. We will reproduce the bug on purpose and then fix it.

### What you'll learn

- How `resmgr_attach` and the `iofunc` layer fit together, and how to extend the per-open (OCB) structure
- How to write read and write handlers over a small ring buffer, including a blocking read
- How `_IO_NOTIFY`, `iofunc_notify()` and `iofunc_notify_trigger()` make `select()` and `poll()` work, and why `iofunc_notify_trigger_strict()` with the writer's context does not
- How to run the handlers on a thread pool at a fixed `SCHED_FIFO` priority
- How to check permissions in `io_open`
- How to build with `qcc`, boot a QNX 8.0 QEMU image, copy the binaries over with `scp` and watch samples arrive

### What you'll need

- QNX SDP 8.0 installed on a Linux or Windows host, with a valid license
- Basic C and a shell
- About 4 GB of free disk for the QEMU image, and `qemu-system-x86_64` on the host
- An SSH key pair on the host (we generate one below if you do not have one)

The finished code is in the `code/` folder next to this file: `sensor_rm.c`, `writer.c`, `reader_select.c`, `sensor.h` and a `Makefile`.

## Step 1: How the pieces fit
Duration: 4:00

A resource manager is an ordinary process that does three things:

1. `dispatch_create()` makes a dispatch handle, the channel it will receive messages on.
2. `resmgr_attach()` registers a path in the namespace (`/dev/sensor/0`) and two tables of handler functions: **connect functions** (what happens on `open()`, `stat()`, ...) and **I/O functions** (what happens on `read()`, `write()`, `close()`, `select()`, ...).
3. A **thread pool** loops in `dispatch_block()` and `dispatch_handler()`, calling the right handler for each message.

The `iofunc` layer supplies a default for every handler, so we only replace the ones whose behaviour we need to change. It keeps two structures for us:

| Structure | One per | Holds |
|---|---|---|
| `iofunc_attr_t` | device path | owner, mode, size, locks, and our own ring buffer if we put it around the attr |
| `iofunc_ocb_t` | `open()` | the open flags and the file position, and our own per-reader cursor if we put it around the OCB |

We extend both by making them the **first member** of our own struct. The device looks like this (from `sensor_rm.c`):

```c
struct sensor_dev {
    iofunc_attr_t    attr;          /* must be first */
    iofunc_notify_t  notify[3];     /* select()/poll() arming: input, output, out-of-band */
    sensor_sample_t  ring[RING];    /* the last 64 samples */
    uint64_t         head;          /* sequence number of the next sample */
    int              writer_open;
    sensor_ocb_t    *ocbs;          /* every open descriptor, so a write can find parked readers */
};
```

and the per-open data gives each reader its own place in the stream:

```c
typedef struct sensor_ocb {
    iofunc_ocb_t hdr;               /* must be first */
    sensor_dev_t *dev;
    uint64_t     cursor;            /* next sequence number this reader gets */
    int          parked;            /* a blocking read() is waiting */
    rcvid_t      rcvid;             /* ... for this client */
    struct sensor_ocb *next;
} sensor_ocb_t;
```

For `iofunc` to allocate our bigger OCB, we define `IOFUNC_OCB_T` **before** including `<sys/iofunc.h>`, and register `ocb_calloc` / `ocb_free` callbacks in an `iofunc_funcs_t` that hangs off the `iofunc_mount_t`:

```c
struct sensor_ocb;
#define IOFUNC_OCB_T struct sensor_ocb
#define THREAD_POOL_PARAM_T dispatch_context_t   /* see Step 6 */
#include <sys/dispatch.h>
#include <sys/iofunc.h>
```

Because every open gets a `cursor` starting at the current `head`, **every reader sees every sample written after its own open()**. That is a broadcast stream, not a queue that readers fight over.

## Step 2: Get the code and build it
Duration: 5:00

Open a shell where the SDP environment is loaded (on Windows use Git Bash, or the SDP shell):

```bash
source ~/qnx800/qnxsdp-env.sh
cd codelab/code
make
```

Expected output:

```
qcc -Vgcc_ntox86_64 -O2 -Wall -Wextra -o sensor_rm sensor_rm.c
qcc -Vgcc_ntox86_64 -O2 -Wall -Wextra -o writer writer.c
qcc -Vgcc_ntox86_64 -O2 -Wall -Wextra -o reader_select reader_select.c
```

`-Vgcc_ntox86_64` selects the x86_64 QNX 8.0 target, which is what the QEMU image runs. No warnings are expected. For a Raspberry Pi 4 use `make TARGET=gcc_ntoaarch64le`.

Note: if the build prints a `THREAD_POOL_PARAM_T` or `incompatible-pointer-types` warning, check that the `#define THREAD_POOL_PARAM_T dispatch_context_t` line comes **before** the includes.

## Step 3: The read and write handlers
Duration: 8:00

### Write: append to the ring and wake someone

The writer sends one or more `int32_t` readings. The resource manager stamps each with a sequence number and a monotonic time, and stores it in the ring:

```c
static int sensor_write(resmgr_context_t *ctp, io_write_t *msg, sensor_ocb_t *ocb)
{
    ...
    if ((rc = iofunc_write_verify(ctp, msg, &ocb->hdr, NULL)) != EOK) return rc;
    ...
    if (resmgr_msgread(ctp, vals, nbytes, sizeof msg->i) != (ssize_t)nbytes) return EIO;

    iofunc_attr_lock(&dev->attr);
    for (size_t i = 0; i < n; i++) {
        sensor_sample_t *s = &dev->ring[dev->head % RING];
        s->seq = dev->head;  s->t_ns = now_ns();  s->value = vals[i];
        dev->head++;
    }
    /* ... wake parked readers, then notify select() readers (Step 4) ... */
    iofunc_attr_unlock(&dev->attr);

    _IO_SET_WRITE_NBYTES(ctp, nbytes);
    return _RESMGR_NPARTS(0);
}
```

Three habits to copy from this:

- **Verify first.** `iofunc_write_verify()` rejects a descriptor that was not opened for writing.
- **Read the payload with `resmgr_msgread()`.** The write message carries only a header. The data stays in the client until we ask for it.
- **Lock the device** with `iofunc_attr_lock()` whenever the ring or the notify array changes. The thread pool runs handlers concurrently.

### Read: one sample per call, blocking or not

`read()` returns exactly one `sensor_sample_t`. A reader that falls more than 64 samples behind is moved forward to the oldest sample still in the ring (a sensor consumer wants fresh data, not a stale backlog):

```c
static int next_sample(sensor_ocb_t *o, sensor_sample_t *out)
{
    if (o->cursor + RING < dev->head) o->cursor = dev->head - RING;   /* overrun: skip ahead */
    if (o->cursor >= dev->head) return 0;
    *out = dev->ring[o->cursor % RING];
    o->cursor++;
    return 1;
}
```

If there is nothing to read we have two choices. With `O_NONBLOCK` we return `EAGAIN`. Without it we do **not** reply: we remember the client's `rcvid` in the OCB and return `_RESMGR_NOREPLY`. The client stays blocked in `read()` until a later `write()` finds the parked reader and calls `MsgReply()` for it.

```c
ocb->parked = 1;
ocb->rcvid  = ctp->rcvid;
return _RESMGR_NOREPLY;
```

Two details matter for correctness. When we do have data we send it with `MsgReply()` and return `_RESMGR_NOREPLY`, because a `SETIOV` pointing at a local variable would point at a dead stack frame by the time the dispatcher replies. And we add an `unblock` handler: if a signal interrupts a parked reader, the kernel sends `_IO_UNBLOCK`, and without our handler the client would stay stuck. Ours answers it with `MsgError(rcvid, EINTR)`.

## Step 4: select() and iofunc_notify, and the trap
Duration: 10:00

`select()` and `poll()` on a resmgr device both turn into one message, `_IO_NOTIFY`. The client says "tell me when input is ready". The resource manager has two jobs:

1. In the **notify handler**: say which conditions are already true. If one the client asked for is true, `iofunc_notify()` answers right away. If not, it **arms** an entry in our `notify[]` array and remembers how to reach that client.
2. In the **write handler**: after new data arrives, call a trigger function that walks the armed entries and wakes the clients.

The notify handler is short:

```c
static int sensor_notify(resmgr_context_t *ctp, io_notify_t *msg, sensor_ocb_t *ocb)
{
    int trig = 0;
    iofunc_attr_lock(&dev->attr);
    if ((ocb->hdr.ioflag & _IO_FLAG_RD) && ocb->cursor < dev->head) trig |= _NOTIFY_COND_INPUT;
    if (ocb->hdr.ioflag & _IO_FLAG_WR) trig |= _NOTIFY_COND_OUTPUT;   /* writes never block */
    rc = iofunc_notify(ctp, msg, dev->notify, trig, NULL, NULL);
    iofunc_attr_unlock(&dev->attr);
    return rc;
}
```

Note that "input ready" is **per descriptor**: it is true when *this* reader has a sample it has not read yet (`cursor < head`), not when the ring is non-empty.

Also remember to clean up: `iofunc_notify_remove(ctp, dev->notify)` in `close_ocb`, so a reader that exits or dies does not leave an armed entry behind.

### The pitfall: passing the writer's context

There are two trigger functions, and they look interchangeable:

```c
iofunc_notify_trigger(dev->notify, n, IOFUNC_NOTIFY_INPUT);          /* all armed readers */
iofunc_notify_trigger_strict(ctp, dev->notify, n, IOFUNC_NOTIFY_INPUT);   /* only ctp's descriptor */
```

The `_strict` variant takes a `ctp`, and it notifies only entries that were armed **through the descriptor that `ctp` belongs to**. In a read handler, that is useful: "I just changed this descriptor's state". But in `sensor_write`, `ctp` is the **writer's** message. The writer never calls `select()`, so nothing is armed through its descriptor, and the trigger quietly wakes nobody. It returns normally, with no error and no log line. The readers sit in `select()` until their timeout expires.

This is what happened in QuakeStop on QNX 8.0: the writer's context was passed to the strict variant, and the on-target smoke test's `select()` readers received 0 of 300 packets. The consumers that used a 50 to 100 ms `select()` timeout still got data, because each timeout re-armed `select()`, and `iofunc_notify()` found a sample ready and answered immediately. So the system **looked** fine, but with 50 to 100 ms of polling jitter on the input. The fix was one line (commit `89eede3` of that project):

```diff
-    if (accepted) iofunc_notify_trigger_strict(ctp, st->notify, 1, IOFUNC_NOTIFY_INPUT);
+    if (accepted) iofunc_notify_trigger(st->notify, 1, IOFUNC_NOTIFY_INPUT);
```

After it, all three readers got 300 of 300 packets, and delivery latency (reader's `read()` time minus the resource manager's arrival stamp) was about 0.2 ms at the 99th percentile.

Rule of thumb: **use `iofunc_notify_trigger()` when a different party than the waiting reader causes the event**. Use the `_strict` form only when the event is caused by the same descriptor that armed the notification.

In our code the bug is compiled in with `make BUG=1` (it defines `STRICT_BUG`), so we can watch it fail in Step 8:

```c
#ifdef STRICT_BUG
    iofunc_notify_trigger_strict(ctp, dev->notify, (int)n, IOFUNC_NOTIFY_INPUT);
#else
    iofunc_notify_trigger(dev->notify, (int)n, IOFUNC_NOTIFY_INPUT);
#endif
```

## Step 5: Permission checks in io_open
Duration: 5:00

`iofunc_open_default()` already compares the caller to the device's mode bits. We set the device to `0644` and owned by the writer uid, so anyone can read and only the owner can write. That is not enough on its own, for two reasons: **root passes every mode check**, and the mode says nothing about *how many* writers there may be. So we add our own rules before handing the open to `iofunc`:

```c
static int sensor_open(resmgr_context_t *ctp, io_open_t *msg, sensor_dev_t *dev, void *extra)
{
    int wants_write = (msg->connect.ioflag & _IO_FLAG_WR) != 0;
    iofunc_attr_lock(&dev->attr);
    if (wants_write) {
        struct _client_info ci;
        if ((rc = iofunc_client_info(ctp, 0, &ci)) != EOK) goto out;
        uid_t euid = ci.cred.euid;
        if (euid != g_writer_uid && euid != 0) { rc = EACCES; goto out; }
        if (dev->writer_open)                  { rc = EBUSY;  goto out; }
    }
    rc = iofunc_open_default(ctp, msg, &dev->attr, extra);
    if (rc == EOK && wants_write) dev->writer_open = 1;
out:
    iofunc_attr_unlock(&dev->attr);
    return rc;
}
```

Three things to notice:

- The caller's identity comes from the **message** (`iofunc_client_info`), never from the resource manager's own uid.
- The check and the `writer_open = 1` happen under one lock, so two simultaneous openers cannot both win.
- `close_ocb` clears `writer_open` when the writer's descriptor goes away.

## Step 6: A thread pool at a fixed priority
Duration: 6:00

A resource manager's latency is the latency of its handler threads. Two knobs control it: how many threads there are, and what priority they run at.

```c
struct sched_param sp = { .sched_priority = prio };           /* default 50 */
pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);        /* the main thread joins the pool */

pthread_attr_t pattr;
pthread_attr_init(&pattr);
pthread_attr_setinheritsched(&pattr, PTHREAD_EXPLICIT_SCHED);  /* do NOT inherit from the creator */
pthread_attr_setschedpolicy(&pattr, SCHED_FIFO);
pthread_attr_setschedparam(&pattr, &sp);

thread_pool_attr_t pool = {0};
pool.handle = dpp;
pool.context_alloc = dispatch_context_alloc;   pool.context_free  = dispatch_context_free;
pool.block_func    = dispatch_block;           pool.unblock_func  = dispatch_unblock;
pool.handler_func  = dispatch_handler;
pool.attr = &pattr;
pool.lo_water = 2;  pool.hi_water = 4;  pool.increment = 1;  pool.maximum = 8;
thread_pool_t *tp = thread_pool_create(&pool, POOL_FLAG_EXIT_SELF);
thread_pool_start(tp);                         /* does not return */
```

- `PTHREAD_EXPLICIT_SCHED` makes the threads the pool creates later run at the priority in `pattr`. Without it, they inherit whatever the thread that happened to need more help was running at.
- `lo_water` threads are always waiting; the pool grows by `increment` when fewer than that are idle, up to `maximum`, and trims back above `hi_water`.
- Starting a pool at a priority above your own needs the privilege to do so: start `sensor_rm` as root on the target (a real product would then drop root, keeping only `PROCMGR_AID_PRIORITY`, but that is outside this codelab).
- A resource manager's channel inherits the **client's** priority while a message is being handled, so a high-priority writer is served at its own priority, never below the pool's.

The `THREAD_POOL_PARAM_T` define from Step 1 is what makes the `dispatch_*` callbacks type-check against `thread_pool_attr_t`.

## Step 7: Boot a QNX 8.0 QEMU image
Duration: 10:00

We use `mkqnximage`, from the SDP, to build a ready-to-boot QEMU disk with `sshd` and our public key already installed. If you do not have a key:

```bash
ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/qnx_codelab
```

Make an image directory and build it. `--ssh-ident` installs the key for root, so no password is ever needed:

```bash
mkdir -p ~/qnx-image && cd ~/qnx-image
mkqnximage --noprompt --force --build \
    --type=qemu --arch=x86_64 \
    --ssh-ident=$HOME/.ssh/qnx_codelab.pub \
    --hostname=sensor --cpu=2 --ram=1G
```

Expected last lines:

```
[[NEEDS REAL: output from a run on QNX 8.0 | lead]]
```

Boot it:

```bash
mkqnximage --run
```

In a second terminal, find the target's address and log in:

```bash
mkqnximage --getip
ssh -i ~/.ssh/qnx_codelab root@<ip>
```

```
[[NEEDS REAL: output from a run on QNX 8.0 | lead]]
```

On a Windows host the SDP's tools run under its own bash, and its `ssh-keygen` may lose the empty-passphrase argument. If `ssh-keygen -N ''` stops at a prompt, press Enter twice.

Copy the three binaries over:

```bash
scp -i ~/.ssh/qnx_codelab sensor_rm writer reader_select root@<ip>:/tmp/
```

## Step 8: Run it and watch samples arrive
Duration: 10:00

We use three shells on the target (three `ssh` sessions). All commands are on the target.

### Shell 1: the resource manager

```bash
cd /tmp
./sensor_rm -p 50 -w 1001 0
```

Expected:

```
[[NEEDS REAL: output from a run on QNX 8.0 | lead]]
```

The line it prints is `sensor_rm: 1 device(s) under /dev/sensor, SCHED_FIFO 50, writer uid 1001`. Check that the device and the thread priorities exist:

```bash
ls -l /dev/sensor
pidin -p sensor_rm
```

```
[[NEEDS REAL: output from a run on QNX 8.0 | lead]]
```

You should see `/dev/sensor/0` as a character device owned by uid 1001 with mode `crw-r--r--`, and the pool threads at priority 50 `FIFO`.

### Shell 2: a select() reader

```bash
/tmp/reader_select /dev/sensor/0 20 1000
```

It waits in `select()` (up to 1 second per wait) and prints each sample it drains.

### Shell 3: the writer

```bash
/tmp/writer /dev/sensor/0 20 50
```

This sends 20 readings (1000, 1010, ... 1190), one every 50 ms. Expected writer output:

```
[[NEEDS REAL: output from a run on QNX 8.0 | lead]]
```

Expected reader output. Each sample arrives about 50 ms after the previous one, with a sub-millisecond latency, and none of them says "found after select timeout":

```
[[NEEDS REAL: output from a run on QNX 8.0 | lead]]
```

The final line should read `reader: 20 samples, <n> select() wake-ups, 0 late`. A `late` count of 0 means every sample woke `select()` by itself.

### Reproduce the bug

Stop `sensor_rm` (Ctrl-C in shell 1), rebuild on the host with the bug compiled in, copy it over and repeat the reader and writer:

```bash
make clean && make BUG=1 sensor_rm
scp -i ~/.ssh/qnx_codelab sensor_rm root@<ip>:/tmp/
```

With 20 samples at 50 ms (1 second of writing) and the reader's `select()` timeout at 1000 ms, what we expect to see is that the reader sits in `select()` for the whole second, then wakes on its timeout, and finds all 20 samples at once:

```
[[NEEDS REAL: output from a run on QNX 8.0 | lead]]
```

Every line carries `(found after select timeout)`, with latencies spread from 0 up to 1000 ms, and the summary shows `0 select() wake-ups, 20 late`. Same data, same write path, one argument different. Rebuild without `BUG=1` to get back to the fixed behaviour.

### Check the permission rule

```bash
on -u 2000 /tmp/writer /dev/sensor/0 1 10     # a different uid: should be refused
on -u 1001 /tmp/writer /dev/sensor/0 1 10     # the configured writer uid: accepted
/tmp/writer /dev/sensor/0 1 10 &  /tmp/writer /dev/sensor/0 1 10    # a second root writer while the first is open
```

```
[[NEEDS REAL: output from a run on QNX 8.0 | lead]]
```

The first should fail with `Permission denied` (`EACCES`). The second should work. When two writers overlap, the later one should get `Device busy` (`EBUSY`).

## What we learned
Duration: 2:00

We built a resource manager that exposes a sensor stream as a device, and made `select()` readers work. The takeaways:

- `iofunc` gives us defaults. We extend `iofunc_attr_t` and `iofunc_ocb_t` by making them the first member of our own structs.
- A per-descriptor cursor into a ring buffer gives broadcast semantics: every reader sees every sample after its open.
- `select()` support is two halves: `iofunc_notify()` in the `_IO_NOTIFY` handler arms, and a trigger in the write handler wakes. Wake with `iofunc_notify_trigger(notify, n, IOFUNC_NOTIFY_INPUT)`. **Do not pass the writer's `ctp` to `iofunc_notify_trigger_strict()`**: it wakes only readers armed through the writer's own descriptor, which is nobody.
- Test `select()` with a timeout longer than your data interval, and check the "late" count. A short timeout hides the bug, because it turns your `select()` into a poll.
- Checks that matter (who may write, how many writers) belong in `io_open`, because `iofunc`'s mode check lets root through and knows nothing about your rules.
- Fix the pool's priority with `PTHREAD_EXPLICIT_SCHED` and `SCHED_FIFO`, so handler latency does not depend on who created the thread.

### Where to go next

- Add `devctl()` handlers for a health query, using `iofunc_devctl_default()` for the rest.
- Add the `_NOTIFY_COND_OUTPUT` side for flow control if writers can outrun readers.
- Drop root after the pool starts, keeping only the abilities you need (see `procmgr_ability()`).
- Read the QNX documentation for `iofunc_notify()`, `iofunc_notify_trigger()` and the *Writing a Resource Manager* guide.
