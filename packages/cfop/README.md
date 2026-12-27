# 3×3 CFOP analysis engine

A standalone C++17 library and JSON CLI. It links the native cube mechanics directly and takes a scramble or reachable 54-facelet state. Solve review also accepts the verified moves that were played.

```sh
cmake -S packages/cfop -B /tmp/cptimer-cfop -DCMAKE_BUILD_TYPE=Release
cmake --build /tmp/cptimer-cfop
ctest --test-dir /tmp/cptimer-cfop --output-on-failure
/tmp/cptimer-cfop/cfop --scramble "R U R'" --actual "R U' R'"
/tmp/cptimer-cfop/cfop --scramble "F2 D R2 U' B L2" --two-look
```

Use `--state` for facelets in URFDLB face order with each face in row-major order and colors encoded as URFDLB. The starting frame is the frame of the supplied state or the standard solved frame used to apply a scramble. `--cross` selects one color using its URFDLB label. D is yellow and is the default. If the selected center is away from D, candidate lines include a physical setup rotation. All output moves replay directly from the corresponding start state.

Review compares each alternative with the entire remaining actual sequence at the reported zero-based move index. Checkpoints use the first observed advance in CFOP milestones, with solved slots tracked in a cross-down frame. Use position exploration at a selected replay state if an incidental milestone makes a review checkpoint ambiguous. Actual moves are scored as supplied. The repertoire restricts candidates and the CLI does not infer which algorithms the solver knows.

The exact counts treat each outer, wide or slice token as one turn, including half turns. Physical rotations are counted separately. The ranking adds one point for each turn, two per physical rotation, one extra per F or wide F turn, and two extra per B or wide B turn, all in the notation frame at that move. The front/back extras are rough ergonomics proxies used consistently across a continuation. R and L have the same cost. A negative heuristic delta favors the candidate under this scoring model. The engine has no timing input, grip model or personalized seconds estimate.

The cross distance table proves an outer-face half-turn minimum for just the selected cross. The continuation search retains cross actions at the minimum and one turn beyond, then uses bounded F2L trigger search and a beam of continuations. For an insertion heavy in front or back turns, the solver also tries yawing the cube and doing the equivalent insertion in that new frame. It retains a yaw variant when the insertion scores lower after charging for the rotation. The reference repertoire uses the existing native OLL and PLL algorithms with AUF and yaw variants. Two-look uses explicit edge orientation, corner orientation, corner permutation and edge permutation subsets. Every returned line includes final alignment and replays to a solved cube.

`--work` is an expansion limit per position or review checkpoint. One-time table initialization sits outside this counter. `--beam` and `--lines` control retained alternatives and distinct first choices. A finished run means the bounded generators finished. It can return fewer lines than requested or an empty list. The library cancellation callback can also enforce a caller deadline. Increasing the budget does not prove the best complete CFOP solution under this model.

## Decision grades

CLI solve reviews include the actual move range `[start, end)`, the grade and its basis. For a searched comparison, the actual decision cost is the played segment plus the best continuation found from its endpoint. The reference is the best complete line found from the same starting state. This comparison does not charge later played moves to the earlier decision. Positive `choiceLoss` favors the reference within the unitless score model.

- **Great** means the played segment with a searched continuation beat the reference by at least two points.
- **Good** means the compared scores were within the default tolerance.
- **Inaccuracy** means a three-point or larger gap. A searched comparison remains heuristic.
- **Blunder** requires a replayable replacement reaching the identical cube state and frame at least six baseline points more cheaply using turns and rotations alone. The same-state Inaccuracy rule also uses this baseline. For this grade, `gradeAlternative` is the replacement segment; for a searched comparison it is a full reference line.
- **Unclear** means the search lacks enough coverage or a complete line to grade the choice.

The native iOS reconstruction feeds accepted, finish-confirmed move lists into this review and displays the marks in Solve review on the Reconstruction screen. Selecting a mark jumps to the starting cube state and opens a move-by-move alternative. The cross color and two-look profile are inferred from the native split report. The grades are conditional on the reconstructed moves, and the thresholds are initial heuristics. The score does not estimate seconds saved.

### Same-pair F2L comparisons

When an actual F2L segment adds exactly one pair and keeps the cross and previous pairs, the review can show a short alternative to the same slot. Both endpoints must leave the exact same set of slots solved, named in the starting cross-down frame. The other pieces and final grip orientation can differ. The comparison shows exact turn and rotation counts and has its own replay in the iOS review. It is independent of the full continuation used for the decision grade.

The targeted search uses up to 20,000 expansions from the remaining work budget at each checkpoint and reports a distinct alternative only when it matches or improves the heuristic score. A missing comparison can mean the bounded search did not find one or the recorded segment did not isolate a single pair.

### Pair order through F2L

When the replay identifies a single first pair and the F2L search beam contains a line starting with a different single pair, review compares those two routes from the same checkpoint until all four slots are solved. The played route uses the recorded F2L moves. The alternative is the lowest-scoring different-first-pair route found in the retained F2L beam, even if the played route scores better. Both show exact turn and rotation counts and a heuristic score. The scores compare the two whole routes and therefore include later F2L execution choices.

The CLI returns both move lists under `pairOrder`, and the iOS review can step through either. The endpoints can leave different last-layer cases. OLL and PLL moves are outside this comparison, and the solve grade continues to use its separate evidence.

### Flag a suspect reconstruction move

In iOS Reconstruction, pause at the first move you suspect and tap **Flag move**. The flag is saved with the local solve. Decisions whose evidence extends through that move show **Unclear**, including decisions that start later. A longer pair-order comparison can be hidden while the earlier grade remains available. **Clear flag** restores the original review. The flag leaves the footage, move list and reconstructed cube states available for inspection.
