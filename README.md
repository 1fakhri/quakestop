# QuakeStop

An earthquake safe-stop controller for a metro line, running on **QNX 8.0**. Real seismometer recordings go in; a deterministic decision comes out; trains brake, station elevators and escalators park, and platform doors hold, on time while the rest of the box is overloaded or failing.

> Work in progress for the QNX Global Hackathon 2026. Build and run instructions land with the first runnable target build.

## Layout
- `target/` QNX 8.0 processes (C, `qcc`): station resource managers, replayer, detector, asset controllers, forecaster, supervisor, statusd
- `corpus/` corpus builder: real recordings from public FDSN services (NCEDC, SCEDC, GEOFON, EarthScope)
- `model/` the escalation-only forecaster (gradient-boosted trees → ONNX)
- `console/` the operator console (Next.js) and its bridge to the QNX target
- `scripts/` QEMU, build, deploy and smoke-test scripts

## License
MIT (see `LICENSE`). Third-party data and models keep their own licences (see `NOTICE` and `corpus/manifest.json`).
