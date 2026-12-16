# My Trends · Effective ownership near your rank

Research and implementation plan · 15 December 2026 · baseline API `dee3ae1` · app `2748eeb`

**Status** · Both phases are implemented locally. The ranking follow-up and sampler have a release checklist below. Independent validation requires future gameweeks collected with the trial enabled.

## Recommendation

Keep the weighted average of scoring multipliers. **Change what happens when too few managers fall in the user's rank band.** Use nearby bands from the same gameweek, show how local the estimate is, and draw a better sample from the previous standings. Keep the existing points and rank formulas.

The reported team's saved GW11–15 analysis used **33.92% EO in GW15**. There were **zero** sampled teams in its 100,001–250,000 rank band. This inflated Jackson's estimated contribution above the field. The new estimator produces **68.16%**, with substantial uncertainty because every observation comes from another band.

In [the three-week comparison](#evidence-for-choosing-a-fix), the mean absolute gap from the larger finalized sample fell from **9.19 to 3.29 percentage points** for commonly owned players. [The implementation plan](#implementation-plan) starts with a worker change and a visible source label for each week.

The first release can use the benchmarks we already store. It needs a coordinated API and app change, with no new FPL requests. A second release should improve who we sample. Neither release should set a 60% minimum, infer EO from a player's points or import LiveFPL as an input.

## What happened to Jackson

I inspected the deployed 2026–27 GW15 aggregate publications read-only. The local database held 2025–26. The serving snapshot was generated at **11:00:44 UTC on 15 December**, with FPL checks still pending. N. Jackson was element 166 and had 20 points.

[LiveFPL's EO table](https://plan.livefpl.net/EO) showed **60.27% Top 10k EO**, 0.66% captaincy and 0% triple captaincy for Jackson at the time of research. The table rolls forward. The screenshot's 60.3% matches that column. [LiveFPL's rank page](https://www.livefpl.net/rank?id=955702) offers a Top 10k and Near U pairing, so **61.8%** is the likely local comparator if that pairing was selected. LiveFPL also offers a [100K–200K sample](https://www.livefpl.net/rank?id=2527244). The crop does not verify its exact group, time or substitution state.

I replayed the snapshot's aggregate inputs through the baseline API's `readExposure`, `readCaptainRates` and `exposureForPlayerGw` functions. The last column is the wider blend implemented below. Each row represents the manager's **overall rank after GW14**. These are single-week estimates.

| Rank entering GW15  | Managers / pages | Direct sample EO | Baseline API | New estimate |
| ------------------- | ---------------: | ---------------: | -----------: | -----------: |
| 1–10,000            |          64 / 16 |           60.94% |       60.94% |       60.94% |
| 10,001–50,000       |           24 / 6 |           70.83% |       31.60% |       67.48% |
| 50,001–100,000      |          40 / 10 |           72.50% |       31.60% |       70.98% |
| **100,001–250,000** |        **0 / 0** |                — |   **33.92%** |   **68.16%** |
| 250,001–500,000     |            0 / 0 |                — |       33.92% |       62.14% |
| 500,001–1,000,000   |           16 / 4 |           56.25% |       31.60% |       48.83% |
| 1,000,001–2,000,000 |            0 / 0 |                — |       33.92% |       38.68% |
| 2,000,001–4,000,000 |           28 / 7 |           42.86% |       35.17% |       33.44% |
| Over 4,000,000      |          84 / 21 |           19.05% |       19.05% |       19.05% |

### Reproduction of the reported result

The manager started GW15 around rank 115k. The saved GW11–15 section at 11:54:42 UTC flagged `fallback_used=true` and `small_sample_gws=[15]`. Jackson started at multiplier 1 throughout. The per-week EO values were 83.47%, 96.52%, 72.48%, 70.17% and **33.92%**. The API returned their mean, **71.31%**, for the Total line. Only the GW15 line exhibited the reported drop.

The band was empty, so the API used **3,587,374 / 11,352,450 ≈ 31.6%** global squad ownership, plus **2.323 percentage points** of sampled global captaincy and zero triple captaincy. Even the measured global EO was different, at 29.28%. In the adjacent 50k–100k band, 29 of 40 teams had a scoring Jackson and none captained him. The app discarded that 72.5% because coverage fell below 50. Only bands 1 and 9 used their measured EO.

| GW15 input               |     EO | Points above field on a 20-point start | GW15 rank contribution in GW11–15 |
| ------------------------ | -----: | -------------------------------------: | --------------------------------: |
| Saved fallback           | 33.92% |                                 +13.22 |                           +13,674 |
| Screenshot comparison    | 61.80% |                                  +7.64 |                            +9,299 |
| Proposed nearby estimate | 68.16% |                                  +6.37 |                            +9,076 |

All three calculations hold GW11–14 and the same provisional rank curve fixed. The pooled estimate draws 11.0%, 20.5%, 51.6% and 16.8% of its weight from bands 1, 2, 3 and 6. Omitting band 3 or 6 would give 63.52% or 70.55% before applying coverage checks. The 6.36 percentage point gap from the screenshot is a reason to validate direct sampling. A higher number alone is no measure of quality.

**Rank has a separate source of error.** The app's provisional curve placed the manager's score around 85.6k while the saved profile was around 113.9k. Those sources can also update at different times. The gap in levels warrants checking curve shape and freshness, but does not measure error in the slope. The manager gained roughly 634 places overall in the saved profile. Other players, rival scores, hits and the distribution of totals affect that result. A small green arrow cannot identify one player's EO. All scenarios preserve the manager's 20 points.

## Trace of the original calculation

This section describes the baseline revisions above. Steps 5 and 6 have since changed for Team Impact. The [new reader](../src/analytics/readers.ts) computes one reference per gameweek from all eligible bands.

1. [My Trends](../../fpl-trends-app/src/components/MyTrends/my-trends.route.tsx) requests one prepared `/manager/:id/analysis?start=…&end=…`. [The worker](../src/analytics/managerAnalysis.ts) pins publications and computes `sections.teamImpact`. An earlier section may survive a refresh error. Check `sectionGeneratedAt.teamImpact`, `stale`, `sectionErrors` and the revision when reproducing.
2. [The serving view](../prisma/migrations/20261130160000_matchday_benchmarks/migration.sql) prefers a same-version [matchday snapshot](../src/analytics/matchday.ts) while the full publication is provisional. The matchday worker selects 16/16/32 standings pages across the three source strata, up to four entries each. It reuses that roster, projects live lineups and refreshes official picks once checked. The [collector](../src/database/populateManagers.ts) separately targets 500/500/1,000 live and 10k/10k/20k on completion. GW15 had a 2,000-manager provisional publication at 11:17 UTC. The view still served 256. Switching the entire view would also change scoring freshness, comparisons and the rank curve. Even the larger draw had only 12.9 effective managers in band 4.
3. [The benchmark](../src/analytics/calculate.ts) validates full squads. Each populated source stratum must retain at least half its input managers for exposures. [Final builds](../src/analytics/buildBenchmark.ts) reconcile multiplier-weighted points less hits against manager history. Source strata describe the standings pages sampled (1–10k, 10,001–100k, rest). The **target** is one of [nine bands](../src/managers/rankBands.ts) determined separately for every GW by both the manager's and peers' prior overall ranks. Band 0 covers everyone. The range-end stratum is separate.
4. For each eligible team in source stratum `s`, `w = population_s / eligible_s`. For a target band, let `W = Σw` across **all** its teams. Squad ownership is `Σ(w × in_XV) / W`. EO is `Σ(w × scoring_multiplier) / W`. Non-owners and unused bench picks contribute zero. Ordinary scorers and eligible Bench Boost picks contribute one, captains two and triple captains three. A promoted vice gets the actual bonus. See [FPL team rules](https://www.premierleague.com/en/news/2174899/fpl-basics-managing-your-team), [chips](https://www.premierleague.com/en/news/2174900/fpl-basics-explained-how-to-use-your-chips) and [live projection](../src/analytics/matchdayScoring.ts). EO can exceed 100%.
5. [Readers](../src/analytics/readers.ts) deliver one band's rates and Kish effective sample size `n = W² / Σ(w²)`. This measures weight concentration. It ignores correlation on the same standings page. In the GW15 matchday table, weights were equal within each observed band, so effective and raw counts matched. See [Statistics Canada on unequal weights](https://www150.statcan.gc.ca/n1/pub/12-001-x/2015002/article/14236/02-eng.htm) and [CDC on clustered sampling](https://wwwn.cdc.gov/nchs/nhanes/tutorials/varianceestimation.aspx).
6. [Team Impact](../src/managers/getTeamImpact.ts) uses direct EO when `n >= 50`. Below 50 it takes global squad share `q` and mutually exclusive effective captain and triple rates `c,t`. It chooses band rates at `n >= 10` if a player row exists, otherwise global rates at global `n >= 50`, otherwise zero. It reports `max(q, c+t) + c + 2t`. This loses local selection and bench behavior. Both captain and EO rates come from the same exposures despite older comments about a separate source. Live `q` comes from mutable, rounded `selected_by_percent` via [matchday overrides](../src/analytics/matchdayPlayers.ts). Historical `q` uses maximum fixture `history.selected` divided by ranked population. GW1 has a separate official-share anchor plus the sampled EO-minus-ownership adjustment when supported.
7. For each week, [excess](../src/managers/teamImpactCalc.ts) is `(user multiplier − EO) × player points`. For range-end total `S` and score-to-rank [curve](../src/managers/rankMovement.ts) `R`, impact is `R(S − Σexcess) − R(S)`. Per-week rank values are successive differences on that same curve. Global rank movement and sums of independent player impacts can differ.

### Why the original UI concealed this

[PlayerImpactRow](../../fpl-trends-app/src/components/MyTrends/TeamImpact/player-impact-row.tsx) displays rounded average EO only on Rank killers. Owned rows show starts. [PlayerImpactDetail](../../fpl-trends-app/src/components/MyTrends/TeamImpact/player-impact-detail.tsx) displays per-week EO and an arithmetic mean under Total. Owned averages cover weeks held, including bench weeks. Rank killers skip owned weeks and zero EO. Their historical query skips zero scores, while the matchday overlay can put zero scores back. A selected range can therefore show a different average even with consistent weekly math.

[TeamImpactNotes](../../fpl-trends-app/src/components/MyTrends/TeamImpact/team-impact-notes.tsx) ignores `fallback_used` and `small_sample_gws`. The original tooltip describes every EO as belonging to the user's comparison group. It leaves no way to tell when the group changed.

## Evidence for choosing a fix

The [read-only backtest](./my-trends-eo-backtest.sql) compares the last checked 256-manager matchday publication with the corresponding finalized 40,000-manager publication in GW12–14. All 27 finalized bands had effective size ≥50. The small draw missed that cutoff in **23 of 27** bands, including four empty bands. This is a recurring coverage issue.

Each observation is one player, band and GW, equally weighted. The main comparison uses matchday `selected / population >= 0.05` before rounding. That gives 201 player-weeks × 9 bands = **1,809 observations**. All five methods returned a value for every one. Errors below are absolute differences from the final estimate in percentage points (pp). Points error equals `abs(EO gap as a fraction × player points)`.

| Method                                                    |    Mean gap | 95th percentile | Mean points error |
| --------------------------------------------------------- | ----------: | --------------: | ----------------: |
| Baseline fallback                                         |     9.19 pp |        29.08 pp |             0.296 |
| Lower direct cutoff to 10                                 |     6.33 pp |        23.50 pp |             0.235 |
| Use pooled estimate below 50                              |     3.54 pp |        13.68 pp |             0.149 |
| Gradually reduce pooling from 25 to 50                    |     3.59 pp |        13.77 pp |             0.151 |
| **Wider gradual blend with less weight on large samples** | **3.29 pp** |    **11.35 pp** |         **0.136** |

The initial gradual blend avoided a jump at 50 but worsened the 95th percentile in the 2M–4M band from 15.27 to 15.63 pp. Large neighboring bands could dominate. I tested balancing the two sides, widening the distance weighting and reducing the influence of sample size. The wider blend with square-root weights improved that band's 95th percentile to 10.43 pp. It had the lowest mean and 95th percentile gaps in the main comparison among the five methods above. I recommend it for the first trial.

- **Thin bands** improved from 10.29 to 3.37 pp across 1,543 observations. The other 266 were unchanged. In the 264 observations with no local sample, mean gap fell from 11.15 to 3.87 pp. Lowering the threshold alone changes none of those cases.
- **The reported rank band** improved from 11.67 to 3.12 pp across 201 observations. Across all 18,279 observations including rarely picked players, mean gap went from 1.34 to 0.46 pp.
- **Hauls** of 10+ points in the main group improved from 9.91 to 4.61 pp. Estimated excess error fell from 1.109 to 0.562 points over 126 observations. The trial underestimated EO for these players by 1.44 pp on average. The baseline method overestimated it by 0.85 pp. Monitor this bias even as absolute error falls. Across the 703 observations with finalized EO ≥10%, signed bias improved from −7.19 to −1.06 pp.
- **By week**, mean gap went from 9.38 to 2.88 pp, 8.53 to 3.51 pp and 9.64 to 3.50 pp.
- **Limits** include three weeks, related observations, possible overlapping draws, and the final sample's own variation. The stored matchday rows have already passed FPL checks. They cannot validate earlier autosub projections. These comparisons informed the choice of method. Reserve fresh weeks and an independent preselected sample for verification.

Run the SQL with `psql -X -v ON_ERROR_STOP=1 -f docs/my-trends-eo-backtest.sql` from the API repository against a configured database with both publications. It reads aggregate fields only. Check both `cells` and `evaluated` before comparing future windows. A missing candidate estimate must count against coverage.

## Implementation plan

### 1. Reproduce the issue and fix the estimator in the worker

- Add a small regression fixture from the GW15 table. Use the same frozen revision for both tabs. For any reported entry, compare the GW15 row for `start=15&end=15` against the same week inside the reported range. Check prior rank, selected tab, section freshness, multiplier, `ownership_pct`, `eo`, `excess` and the range mean separately.
- In [readers.ts](../src/analytics/readers.ts), index all exposures once per GW in the pinned context. Preserve separate band-level support even if a particular player is absent. Add a pure estimator that computes weights once per target band and week. Reuse its player map for owned and unowned rows in [getTeamImpact.ts](../src/managers/getTeamImpact.ts). Remove the mixed ownership/captain fallback from that path.
- Use the following trial rule for known prior ranks. Let `x_j` be the pair of full-XV ownership and EO rates (EO includes effective C/TC bonuses) in observed band `j`. Use the same weights across all players and vector components. The direct estimates already include source-population weights. The second weighting below only controls how much to borrow between bands.

```text
b = target band from prior overall rank
n_b = 0 if b is absent
J = observed bands 1..9 with |j − b| ≤ 3
support = Σ[n_j × exp(−(j − b)² / 2)]
a_j = √n_j × exp(−0.5 × ((j − b) / 1.5)²)
pool = Σ(a_j × x_j) / Σa_j
d = clamp((n_b − 25) / 25, 0, 1)
estimate = d × x_b + (1 − d) × pool
```

- Return direct values first if `n_b >= 50`. For smaller bands, require at least two observed bands in `J`, at least one within one band of the target and `support >= 10`. When the target is missing, use the pool alone. A player absent from an observed full-XV band contributes zero there. Missing bands contribute no weight. Band 0 never participates in pooling. Keep full precision until display. The narrower trial used the support terms as pooling weights. The support rule stays fixed across trials. These are starting parameters. Band numbers approximate distance and the actual rank widths vary.
- If support fails or the manager has no prior rank, use band 0's measured full-XV rates if global effective size is at least 50. Label them **Overall**. Use that same rule in GW1, where a prior rank does not exist. Evaluate the existing GW1 anchor separately against stable deadline counts. GW1 was outside this study. If no reliable comparison exists, return **Unavailable** and preserve personal points. Never substitute raw squad popularity for EO.
- Keep the existing scoring and nonlinear rank formulas. Do not recalculate transfers, range rank or the Top 10k captain template as part of this fix. [Captain Impact](../src/managers/getCaptainImpact.ts) separately selects captain rates at 10 and uses global ownership for context. Audit its labels and use the shared estimator for any future “near you” captain rates, keeping intended captain picks distinct from effective bonuses.

### 2. Make the comparison visible and consistent

- In the Team Impact response, replace `avg_eo_in_stratum` with `avg_eo` and add a compact per-GW reference list containing `gw`, prior rank band bounds, `method` (`direct`, `pooled`, `overall`, `unavailable`), and publication state (`live`, `checked`, `final`, `missing`). Keep counts and weights internal. Expose nulls for unavailable rates, excess and affected rank values, including pitch tiles. The HTTP handler still reads prepared results only.
- Label single-week EO **Near your rank**, **Estimated from nearby ranks** or **Overall**, with live status separate. Show the prior rank interval in details. Render missing values as a dash. Label the range column **Avg EO** and explain which weeks count. Flag weeks that use overall data. Avoid suggesting that the range-rank accuracy meter describes EO.
- Keep owned averages over weeks held. For Rank killers apply a consistent filter after the live overlay, using unowned weeks with nonzero player points, including negatives and measured zero EO. Use those same weeks in detail and averages. When a relevant comparison is unavailable, show coverage, withhold incomplete comparative totals and suppress a misleading full-range Rank killers ordering. Keep known points visible. Never derive excess from range-average EO.
- Regenerate both [API and app contracts](../scripts/generate-analytics-contracts.mjs) with `npm run contracts:generate` and verify with `npm run contracts:check`. Update row, detail, notes, pitch, sorting and the [rank-impact explainer](../../fpl-trends-app/src/components/CaseStudies/rank-gain-loss.route.tsx) together.

### 3. Collect the missing local observations

- Build an EO-specific roster before GW results can affect selection. After GW `g−1` is checked, sample pages **within each of the nine bands** on those standings. Use deterministic season/GW/band seeds, sample without replacement, record page IDs, membership, inclusion probabilities and rank ties at boundaries. Freeze membership before scoring. If that window was missed, use a verified prior archive with known sampling probabilities or stay with the first release.
- Start a budget trial with 16 pages × 4 managers per band, 576 managers across 144 pages. Fetch only relevant GW picks after the deadline, use the existing governor and backoff, reuse validated picks and rescore stored squads with the live feed. Refresh the same entries after checks. Compare with 32 pages × 4 if budgets allow. Even 64 independent binary observations near 50% have roughly 6.25 pp standard error. Measure page clustering and captain variance before choosing a permanent size.
- Keep this roster separate from rank and comparison sampling. The existing [Top 10k follow-up](../src/analytics/followTop10k.ts) has useful deterministic selection but stores no picks. Never append its entries or the 2,000 provisional managers to the matchday sample without accounting for duplicate managers, different selection times and unequal inclusion probabilities.
- Weight by inverse inclusion probability and adjust for missing responses within the actual sampling design. Track page counts, refusals, dominant weights and held-out error. Publish the EO roster revision with the scoring feed revision, even if scores did not change. [The current feed hash](../src/analytics/matchday.ts) alone misses roster-only updates. Preserve bounded aggregate snapshots at deadline, midweek and check time for future comparisons. Keep a separate versioned replay source for the new design. Promote the final estimate only after reconciliation and validation.

### 4. Validate and release

1. **Unit tests.** Pin the 256-manager example. The old path returns 0.339231 for the empty fourth band. The trial returns about 0.681557 and +6.37 excess, with the top 10k unchanged at 0.609375. Verify ownership and EO separately, including valid zero, EO above 100%, promoted vice, TC, Bench Boost, unused bench, late entry, GW1, no usable squads, blank and double GWs, negative points and rank changes across boundaries. Vary only the player's score and assert EO is unchanged for fixed squads and multipliers. Check continuity at 25 and 50 and test every unsupported branch.
2. **Integration and UI tests.** Exercise live → checked → finalized, a saved section on refresh failure, missing weeks and a roster-only update. Verify consistent weekly EO across ranges and tabs, means over the intended weeks, totals reconciling to points minus hits, and rank marginals summing to each player's range impact. Check source labels on mobile and desktop. Keep the range-rank accuracy meter independent.
3. **Run both methods before switching.** Freeze the trial parameters. Recheck GW15 after final publication and use at least four later untouched GWs for acceptance. Compare the same player, prior band and scoring state against independent held-out pages, with the final publication as a second reference. Hold entire pages out within source strata, summarize uncertainty by GW and page and avoid treating player rows as independent trials. Compare early, midweek and checked snapshots separately. Check large hauls, captain-heavy weeks, missing bands, lower ranks and outcomes near band edges. Log aggregate method usage, support and drift.
4. **Proposed release criteria.** On the ≥5% selection group, target at least a 25% reduction in mean absolute EO gap versus the baseline, a lower 95th percentile and lower mean absolute excess error. Require no band to worsen by over 1 pp in mean or 95th percentile, report signed bias for hauls and keep directly supported outputs identical. Report availability and overall fallbacks separately. Count unavailable cells and compare on matched cells so abstaining cannot win. Revisit the kernel or sampling if these fail. Separately replay the rank curve against contemporaneous standings around the user's score and compare changes for ±1, 5 and 10 points. Flag stale or poorly supported rank estimates.
5. **Deploy worker, API and SPA together.** Give the prepared result format and EO method explicit versions. Use the same revision helper in [store.ts](../src/analytics/store.ts) and [http.ts](../src/analytics/http.ts), including the EO version and any independent publication ID. Verify incompatible saved results become cache misses. A schema check alone can still accept an obsolete method with the same fields. Prevent both the HTTP stale response and the worker's prior section fallback from reusing those estimates. Rebuild on demand from existing publications. Keep benchmark `CALCULATION_VERSION` unchanged for reader-only changes. A blind bump could hide historical weeks with no replay archive.
6. **Rollback.** Keep published facts and the previous release intact. Compare preparation latency, payload size, queue depth, feed freshness and fallback rates. If results regress, revert the coordinated release and isolate the new prepared results from the old parser. During sampling trials also track governor backoffs, page failures, storage and worker memory. Revert to the existing sample if collection affects live updates.

## GW15 after FPL checks

The larger finalized GW15 publication gave Jackson **58.10% EO** in the 100,001–250,000 prior-rank band, with an effective sample size of **213.25**. That gives **+8.38 points above the field** on his 20-point start. The earlier nearby estimate of 68.16% was 10.06 percentage points above this larger estimate. The original 33.92% estimate was 24.18 percentage points below it. The finalized and live estimates describe different scoring snapshots.

Repeating the existing SQL backtest for GW15 alone gave 603 matched comparisons for players selected by at least 5% of managers. The wider blend reduced mean absolute gap from **7.48 to 2.87 pp** and the 95th percentile from **23.91 to 9.82 pp**. In the 100,001–250,000 band the mean gap fell from **10.52 to 2.81 pp**. This replay used the old matchday draw. The new frozen roster can be evaluated once it collects future weeks.

## Sampling trial and rank-curve follow-up

### Trial operation

- The next deadline comes from the existing bootstrap ingestion. When the current GW is checked, the worker can freeze the next draw before its deadline. A missed window uses the existing estimate. The roster records the planned pages, actual selection, official prior ranks and probabilities. Entries tied across a band boundary retain their source page for weighting.
- A full weekly draw requests up to 144 standings pages and 576 squads per pass. It uses four concurrent requests, the existing governor and shared FPL cooldown. Live scoring reuses stored squads. After FPL checks the week, the worker fetches official picks and reconciles gross points against the checked feed. Each phase has up to three collection attempts and only retries missing entries. A checked sample requires an available checked matchday feed.
- The worker keeps the earliest usable live estimate, latest live estimate and the checked estimate. The replay has the feed, baseline exposures, sample coverage and separate rates for held-out pages. Live weights are adjusted for response within the source group. A band can replace the existing estimate if it meets all three serving thresholds of 13 pages, effective sample size of 50 and no individual weight above 5%. An exact match to the serving benchmark revision ties EO to its scoring feed. The finalized population benchmark takes precedence.
- Run `npm run analytics:calibrate-eo` against the trial database. It reports per-week and per-band coverage and paired errors for players selected by at least 5% of managers. The held-out reference uses up to three separate pages per band. The training sample has up to 13 pages. Checked snapshots can also be compared with the larger finalized publication. Look at multiple untouched weeks and response rates before promoting. The 12 possible held-out managers per band per GW make a single-week comparison noisy.

### GW15 score-to-rank replay

The standing snapshot at 12:15:22 UTC placed 959 points at rank **114,508**. The matchday snapshot at 12:00:44 gave **85,586**. The saved entry rank was **113,947**. The sources were captured at different times. This comparison checks the actual curves and gives an indication of the magnitude of the discrepancy.

| Change from 959 points | Matchday places | Standings places |
| ---------------------- | --------------: | ---------------: |
| −1 pt                  |          −1,758 |           −5,413 |
| −5 pts                 |         −11,074 |          −29,813 |
| −10 pts                |         −11,953 |          −63,745 |
| +1 pt                  |          +1,758 |           +5,038 |
| +5 pts                 |         +11,602 |          +22,942 |
| +10 pts                |         +17,227 |          +42,761 |

The old selector discarded provisional standings whenever a matchday sample existed and standings were older than three minutes. The worker now prefers full-coverage standings for the existing 45-minute freshness window. It pins the curve points and capture time with the benchmark data. A new capture invalidates prepared results even when neither EO nor fixture points change. If only older curves are available, the UI flags stale estimates.

### Coordinated rollout

1. Build the API and SPA and apply the additive EO sampling migration. If the API uses a restricted PostgreSQL read role, grant the two column-level permissions for rank-curve metadata and trial aggregates in `ops/postgresql-roles.sql`.
2. Deploy the worker, API and SPA together. The changed Team Impact contract will rebuild prepared results on demand. Check health and the analysis for entry 18885, including source labels and rank-curve capture time.
3. Set `EO_SAMPLING_MODE=shadow` on the worker before a future deadline and observe the next four complete draws. The default has collection disabled. Watch `eo_frozen`, `eo_picks`, `eo_scored`, FPL cooldowns and matchday freshness during the trial.
4. Use the paired reports and the thresholds in step 4 before enabling `EO_SAMPLING_MODE=serve` on both worker and API. Switch back to `shadow` to stop serving the trial or unset the setting to also stop collection. Leave the additive tables in place during rollback.

## Checks completed

Read-only production checks covered the two GW15 publications, the reported entry's saved Team Impact section and trajectory, the matching score curve and the GW12–14 aggregate pairs. The original calculation reproduced the saved weekly EO, excess and rank attribution. The SQL replay independently verified the candidate comparison.

All 105 API tests passed with both PostgreSQL suites enabled on an isolated local database. The suite exercised pre-deadline roster freezing, live and checked pick collection, feed-matched trial serving and two independent cache refresh paths. The calibration command also returned the expected matched counts and paired errors on a saved trial fixture. The prepared response test checks that unavailable comparisons preserve personal points while withholding rank impacts and incomplete comparative totals.

The TypeScript estimator replayed the same 1,809 comparisons using rates rounded to six decimal places and reproduced the SQL mean and 95th percentile to two decimals. A browser check with sample data at 375 and 1,200 pixels verified the weekly estimate, excess, source label and missing-value display. The on-screen estimate rounds to 68.2% and +6.4 excess points.

A future live trial is needed to validate the proposed draw and response adjustment. GW15 had already passed its deadline when this sampler was implemented.
