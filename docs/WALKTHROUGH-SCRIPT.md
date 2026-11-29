# Walkthrough Voiceover Script (`@kruschdev/pascal-plugin-hvac`)

Timed narration script synchronized to [`assets/demo-walkthrough.mp4`](https://github.com/kruschdev/pascal-plugin-hvac/releases/download/v0.2.1/demo-walkthrough.mp4) (`1280 x 720` H.264 @ 24fps + 48 kHz AAC voiceover via `gemini-3.8-flash-tts` voice `Charon`, singular first-person voice).

## Clean Continuous Narration Text (TTS Input)

```text
This is Pascal Plugin HVAC, the final MEPS plugin I built for Pascal Editor, completing the four-trade suite alongside Structural, Plumbing, and Electrical. Running live on the Two-Story Modern Farmhouse, one click runs Manual J sizing, links placed grates, the kitchen range hood, and the outdoor condenser, and keeps every grate and duct completely out of the attached two-car garage.

Flip to Low Walls with Concealed Ducts X-Ray to inspect all four MEPS trades working together. HVAC holds Priority 3, cutting real framing clearances through Structural studs, plates, and floor joists while stepping cleanly around Priority 2 Plumbing pipes. Between floors, a downstairs air handler in the mechanical room serves the main floor through joist-bay soffits, while an independent horizontal attic air handler conditions the upstairs bedrooms and loft inside the roof trusses, all synced to a live 2D floorplan.

Next, I open the interactive 3D Air Handler Cutaway in Pascal's split pane to inspect the evaporator A-coil, ECM blower, MERV-13 filter rack, balancing dampers, and service doors.

Every room flows into the Manual J schedule, six-of-six wired NEC Article 440 breaker handoffs to the Electrical plugin, and eight live Structural framing clearance cuts.

Finally, adjust labor, markup, and tax in the priced BOM with IECC envelope insulation included, verified by a zero-error IMC and IRC compliance audit. Everything is MIT licensed on GitHub.
```

## Chapter-by-Chapter Beat Sheet

| Chapter | Visual On Screen | Spoken Line |
|---|---|---|
| **1. Completing the 4-Trade MEPS Suite & One-Click HVAC** | Two-Story Modern Farmhouse with live Structural Framing, Plumbing, and 200A Electrical Panel -> `Auto-Populate HVAC` -> `6/6 Linked` placed grates & appliances, `6/6 Wired` Electrical handoff, `0 Err · 0 Warn`, empty `2-Car Garage` | "This is Pascal Plugin HVAC, the final MEPS plugin I built for Pascal Editor, completing the four-trade suite alongside Structural, Plumbing, and Electrical. Running live on the Two-Story Modern Farmhouse, one click runs Manual J sizing, links placed grates, the kitchen range hood, and the outdoor condenser, and keeps every grate and duct completely out of the attached two-car garage." |
| **2. 4-Trade MEPS 3D Orbit, Concealed Ducts X-Ray, Two-Story Dual-Zone & 2D Floorplan** | `Low Walls` + `Concealed Ducts: X-Ray ON` -> 3D orbit around Structural + Plumbing + HVAC + Electrical -> `Floor 2` stacked view showing Downstairs Mechanical Room AHU + Upstairs Attic AHU inside roof trusses (`2/2 Linked`) -> `Supply Branch` layer toggle -> `2D` floorplan proving full room coverage & empty 2-Car Garage | "Flip to Low Walls with Concealed Ducts X-Ray to inspect all four MEPS trades working together. HVAC holds Priority 3, cutting real framing clearances through Structural studs, plates, and floor joists while stepping cleanly around Priority 2 Plumbing pipes. Between floors, a downstairs air handler in the mechanical room serves the main floor through joist-bay soffits, while an independent horizontal attic air handler conditions the upstairs bedrooms and loft inside the roof trusses, all synced to a live 2D floorplan." |
| **3. 3D Air Handler, Plenum & Joist-Bay Cutaway** | Split-pane `3D Air Handler Cutaway` -> live 3D drag orbit -> `Cabinet Cover Off` -> `Cabinet Door Closed` -> `Joist-Bay & Open Air Handler` | "Next, I open the interactive 3D Air Handler Cutaway in Pascal's split pane to inspect the evaporator A-coil, ECM blower, MERV-13 filter rack, balancing dampers, and service doors." |
| **4. Manual J, NEC Art. 440 Electrical Handoff & Structural Framing Clearances** | `Manual J (7)` room-by-room schedule -> `Loads & Power/Gas` (`6/6 Wired` NEC Art. 440 circuit handoff) -> `Framing & Soffits (8)` (live IRC R502.8 / R602.6 framing clearance cuts) | "Every room flows into the Manual J schedule, six-of-six wired NEC Article 440 breaker handoffs to the Electrical plugin, and eight live Structural framing clearance cuts." |
| **5. Live Priced BOM + IECC Insulation & IMC/IRC Audit** | `BOM` live Labor (`115 $/hr`), Markup (`15%`), Tax (`8.25%`) edits with `IECC Insulation` -> `IMC Audit (0/0)` green pass banner | "Finally, adjust labor, markup, and tax in the priced BOM with IECC envelope insulation included, verified by a zero-error IMC and IRC compliance audit. Everything is MIT licensed on GitHub." |

## Synthesizing & Muxing Voiceover with Gemini TTS

Run:

```bash
bash scripts/add-voiceover.sh --voice Charon
```

Use `--dry-run` first to validate the exact `gemini-api tts` request offline at zero cost:

```bash
bash scripts/add-voiceover.sh --dry-run
```
