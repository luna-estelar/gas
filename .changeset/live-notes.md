---
'@luna-estelar/gas': minor
---

Live notes: `session.sendMidi([0x90, 60, 100])` sends a MIDI note to the model while a piece plays.

- `session.inputs` lists what the connector takes. `session.input()` is the general form.
- Held notes are released when a Play ends, or by `session.releaseInput()`.
- New warning codes: `input-invalid`, `input-unsupported` and `input-not-accepted`.
- For connectors: optional `inputs` on `ConnectorDescription`, optional `input()` on `Connection`,
  and `parseMidi1`.
