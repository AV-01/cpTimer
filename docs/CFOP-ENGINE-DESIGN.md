# Stockfish-style cube engine: 3×3 CFOP design

## Status and scope

**Design proposal for owner review. Do not interpret this document as approval
to implement the engine or change the app before that review.**

The requested product is an engine that answers:

> From this exact position, what were the best practical CFOP continuations,
> and how did the solver's actual choice compare?

Initial scope is **3×3 and CFOP only**, covering cross, F2L, OLL, PLL and AUF.
The first interface should support position exploration and post-solve analysis.
No new UI, other puzzles, other solving methods, vision rewrite, cloud service,
or LLM/learned evaluator is needed for the first implementation.

The owner is satisfied with current native iOS reconstruction speed. Keep that
working path intact. More forgiving vision and desktop/web/Android reach remain
product directions, but are separate from this analysis-engine design. Marketing
is owner-led. The complete idea backlog is in the
[README](../README.md#product-direction-and-idea-backlog).

## 1. What "Stockfish-style" means

Borrow position analysis, multiple candidate lines, progressively larger analysis
budgets, concrete principal variations, and review of consequential decisions.
A principal variation is a replayable continuation supporting an evaluation.

Do not copy chess minimax: there is no opponent. This is a single-player search
over CFOP choices with an explicit model of human execution cost. The shortest
unrestricted solution is not necessarily the fastest human CFOP solution.

The central addition is **state-based counterfactual analysis**. Instead of only
saying that a pair exceeded a move-count allowance, produce a verified alternative
from the same starting state and explain the comparison.

## 2. Repository and dependency boundaries

**Recommendation for review: one repository initially, with a genuinely separate
analysis library/package.** It can have its own API, tests, name and releases.
Extract it into a separate repository later if ownership or distribution warrants
it. The exact package name and directory layout are not decided.

Keep three responsibilities distinct:

- **Cube core:** valid states, legal moves, notation, replay, rotations and CFOP
  predicates. This is shared infrastructure, not a second implementation per app.
- **Vision engine:** video to reconstructed states, moves and timestamps.
- **CFOP analysis engine:** states/moves to ranked continuations and comparisons.

The analysis library must import nothing camera-specific. Vision is an optional
input source, not a runtime dependency. Inputs can come from a supplied cube
state, a scramble plus typed moves, a verified camera reconstruction, or an
imported solve record.

Start with a headless command-line runner and structured output. Reuse the
portable C++ core as the proposed foundation; decide packaging before moving
files. Do not duplicate move tables or maintain another cube simulator merely
to give the engine its own identity. A move into a new repository does not change
existing AGPL or third-party licensing obligations.

## 3. Existing code to reuse

- [Native CubeEngine.hpp](../native/ios/Core/CubeEngine.hpp): 3×3 cubie/facelet
  representations, move application, orientation transforms, parsing, OLL/PLL
  recognition and algorithm access, and CFOP segmentation interfaces.
- [Native CubeCoach.hpp](../native/ios/Core/CubeCoach.hpp): existing report,
  timed-move, phase and coaching boundaries.
- [TypeScript segment.ts](../packages/engine/src/segment.ts): state-based phase
  predicates, orientation handling, F2L slots, skips, AUF and two-look stages.
- [analyse.ts](../packages/coach/src/analyse.ts): timed-solve facts, merged free
  pairs/XCrosses, pauses and rule-based insights.
- [diagnose.ts](../packages/coach/src/diagnose.ts): current findings use estimated
  allowances, move counts, a fixed rotation cost and standard algorithm lengths.
  Those are useful diagnostics, not proof of a superior continuation.

Use the existing implementations and fixtures as references. Reuse or extract
needed primitives rather than rewriting them. Existing generic coaching must
not be mistaken for a completed search-based evaluator.

## 4. Proposed analysis flow

```mermaid
flowchart TD
    A[Validated state and actual moves] --> B[Replay and CFOP decision points]
    B --> C[Generate candidate continuations]
    P[Algorithm repertoire and solver profile] --> C
    C --> D[Bounded CFOP search]
    P --> E[Execution-cost model]
    D --> E
    E --> F[Ranked verified lines]
    B --> G[Compare actual choices]
    F --> G
    G --> H[Evidence-backed findings]
```

Search around meaningful decisions, not by labelling each individual turn good
or bad. Reconstruct what happened first; evaluate alternative choices afterward.
The evaluator must never silently edit the vision result to make a recommendation
look correct.

## 5. Inputs and outputs

These are conceptual requirements, not a finalized wire schema.

**Inputs**

- A scramble or validated initial state, with its orientation convention.
- The actual move sequence for solve review; timestamps are optional.
- Cross color/orientation and allowed color choices.
- The algorithm repertoire and any available solver profile.
- Explicit search resources: bounded work/memory, cancellation and a deadline
  where needed. Deterministic work budgets should support reproducible tests.
- Input quality/provenance, including any unresolved reconstruction intervals.

**Outputs**

- Several ranked, replayable continuations and their resulting states.
- Score components and the assumptions/repertoire used for the comparison.
- Comparisons against actual decisions, tied to move ranges or decision points.
- Search coverage: a proved minimum for a specifically defined subproblem,
  best found under the budget, or incomplete analysis.
- Evidence-backed explanations referencing concrete alternatives.

Do not invent numerical confidence or a chess-style winning percentage. Keep
legal verification, search completeness and execution-model uncertainty distinct.
Uncertain input cannot justify a confident diagnosis of the solver's choices.

## 6. Candidate generation and search by phase

| Phase | Proposed candidates | Evaluation considerations |
| --- | --- | --- |
| Cross | Established cross search retaining several short solutions, not just the first minimum | Execution and resulting first-pair opportunities; allowed cross colors |
| F2L | Valid pair solutions and alternative pair orders | Execution, rotations, solved-work preservation and the next pair |
| OLL | Verified catalogue variants with setup/AUF choices | Actual case, algorithm familiarity and execution characteristics |
| PLL and AUF | Verified variants with setup and final adjustment included | Total completion cost, not isolated algorithm length |

### Cross and F2L

Do not greedily choose the shortest next action. A slightly longer cross can
leave a better first pair; a short insertion can leave awkward remaining pairs.
Carry several candidate states forward and compare their continuations.

Use bounded search over meaningful actions such as cross solutions and F2L
sequences. Cache repeated work, but do not assume the cube state alone captures
all evaluation context: orientation, phase goals, repertoire and any grip model
can affect costs or available actions.

Every candidate must replay legally and achieve its stated goal. Preserve the
cross and relevant solved slots at the end of an F2L candidate; temporarily
disturbing pieces inside a sequence is not automatically wrong. Handle XCrosses,
multislotting, skips and cancellations rather than forcing four isolated pairs.

Any optimality claim must name its metric, goal and completed search coverage.
An exact cross minimum does not establish a globally optimal human CFOP solve.

### Last layer

Initially search verified OLL/PLL catalogue variants, not arbitrary new algorithms.
Support a defined full-CFOP reference repertoire and a restricted repertoire such
as two-look last layer. Distinguish "best among your known algorithms" from
"best in the reference catalogue." Do not assume every solver knows full OLL.

Validate algorithms against real states, orientations and AUFs. Comparing only
notation lengths is insufficient: a longer familiar algorithm can be faster.

## 7. Evaluation: exact facts versus estimates

Keep three evidence classes separate:

1. **Exact mechanical facts:** move counts under explicit counting rules,
   rotations, solved pairs, resulting states and goal completion. Preserve the
   meaning of slice/wide turns and physical rotations when normalizing notation.
2. **Estimated execution difficulty:** awkward transitions, rotations/regrips,
   familiarity and eventually measured algorithm/transition costs. Cube state
   does not reveal finger position or attention. Unknown grip remains unknown.
3. **Observed timing:** actual turn times and pauses. A pause is evidence of a
   pause, not proof of the solver's thoughts or recognition process.

Initially report move efficiency and a clearly labelled heuristic execution score
separately. Do not manufacture precise seconds saved from an unvalidated cost
model or treat every rotation as a mistake. Later, measured execution data could
personalize ranking; a neural evaluator or LLM is not a prerequisite.

## 8. Fair counterfactual comparisons

- **Equivalent horizons:** a short insertion is not better simply because it
  leaves more work undone. Compare complete continuations or explicitly matched
  goals/horizons; label any remaining-work estimate.
- **No hindsight accusations:** an alternative requiring knowledge the solver
  could not reasonably have had is not automatically a blunder. Distinguish
  omniscient position analysis from actionable human advice.
- **No false certainty:** a small heuristic score difference is not proof that
  one choice was faster. Offer viable alternatives or an uncertain comparison.
- **No double-counting:** overlapping findings must not be added as if all
  proposed savings could be realized together. Earlier alternative decisions
  can change later positions and invalidate later advice.
- **Input integrity:** begin evaluation from verified move histories; keep
  uncertain vision intervals separate rather than attributing them to the cuber.

## 9. Proposed first implementation

After owner review, build a headless library and runner covering the scoped
pipeline, in coherent increments:

1. Validate input, replay solves and identify CFOP decision points using the
   existing core and phase predicates.
2. Generate multiple cross candidates with explicit search coverage.
3. Explore F2L solutions and pair orders with bounded lookahead.
4. Complete candidate lines through verified OLL/PLL/AUF repertoire choices.
5. Compare actual choices with alternatives under consistent horizons and costs.
6. Emit structured analysis with replayable lines and evidence, not polished
   coaching prose or new app screens.

The first useful milestone is: given a scramble and a verified CFOP solve,
return a small set of defensible alternative decisions, each backed by an
executable line. That is the distinction from relabelling current statistics.

No implementation has been authorized by this sketch alone. Do not silently
reduce the eventual agreed CFOP scope to a cross-only demo.

## 10. Validation gates

- Every suggested line is legal and achieves its stated goal; verify final
  states independently of the ranking code.
- Correct behavior for orientations, AUFs, skips, XCrosses, multislotting,
  cancellations and temporary piece disturbances.
- Algorithm-repertoire restrictions are respected, including two-look cases.
- Search exhaustion/cancellation is never presented as proof of optimality.
- Same state/profile/budget gives reproducible results where deterministic
  execution is promised; keep timing-dependent interruption status explicit.
- Resource use is bounded. Measure the engine on scoped positions and solves,
  not an unrelated whole-app benchmark.
- Human CFOP experts review practical usefulness, not only shorter notation.
- Start with manually verified move histories so vision errors cannot contaminate
  evaluator validation; test the vision integration separately afterward.

## 11. Decisions to review before coding

- What is the primary objective: reference move efficiency, practical execution
  cost, or personalized speed? How should ties/tradeoffs be presented?
- What reference algorithm catalogue and two-look repertoire ship first?
- Is analysis restricted to the solver's chosen cross color by default, with
  color-neutral comparisons explicitly requested?
- What assumptions about orientation/grip are allowed when that data is absent?
- Which F2L action catalogue and lookahead limits define the initial search?
- What work/memory budgets and result-status semantics should the API expose?
- Confirm the library's language, package/directory layout and initial CLI
  contract. C++ reuse and one-repository packaging are recommendations, not
  completed refactors or an already-existing independent package.

## 12. App and handoff context

The existing released app is **1.6.0 (9), TableHands**:
[release](https://github.com/AV-01/cpTimer/releases/tag/cubevision-ios-v1.6.0-b9),
[source](https://github.com/AV-01/cpTimer/commit/4aeb02b3ddaae3df181e9d4c56ff65bb7ec66e85),
[successful build and tests](https://github.com/AV-01/cpTimer/actions/runs/51910672294).
**1.5.1 (8), NativeANE** is the significant preserved pre-hands-free baseline:
[archived release](https://github.com/AV-01/cpTimer/releases/tag/cubevision-ios-v1.5.1-b8).
Do not overwrite either versioned IPA. Documentation/design work does not require
an app version bump or an iPhone rebuild.

`handoff.md` describes an older 1.4 FlowWorker baseline, and `native/ios/README.md`
describes 1.5.1. Their older runtime/performance descriptions must not override
current source, the current README or the owner's satisfactory iOS-speed report.
The native app now uses the C++ core directly rather than the old WebKit worker.

Optional affordable cloud and wider platform/puzzle support are backlog ideas;
they are not dependencies of this local 3×3 CFOP engine. The README preserves
those ideas and their constraints. This design is self-contained so another
coding client does not need access to the original conversation.
