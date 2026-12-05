Continue the dispatch desk module finalization.

1. Read C:\Users\14698\OneDrive\Desktop\TRUELANE\dispatch-desk\docs\module-reviews\STATUS.md. Work on the FIRST row whose Status is not DONE.
   Do not skip ahead, and do not work on any other row in this conversation.

2. Tell me in two lines which module that is and its current status, then act on the status:

   - TODO or REVIEWING:
     a. Set the row to REVIEWING in STATUS.md.
     b. In C:\Users\14698\OneDrive\Desktop\TRUELANE\dispatch-desk\docs\module-reviews run `python -I make_prompts.py`.
        If it prints VALIDATION FAILED, stop and show me the output: do not review with a stale prompt.
     c. Read the module's prompt file named in the Prompt column, in full, and follow it exactly as your instructions for this
        session (Phase 0 to Phase 3, ending in ExitPlanMode).
     d. When I approve the plan: set the row to PLANNED, put the plan file's full path in the Plan file column, and add the plan
        file's name to that module's plans=[...] in make_prompts.py so later reviews re-check it. Then ask Phase 1's decision
        questions before the first edit.

   - PLANNED or BUILDING:
     a. Read the plan file in the row, the Notes column, and `git log` since the plan to see which phases are already built.
     b. Set the row to BUILDING. Ask the next unbuilt phase's decision questions before its first edit, then build it.
     c. After each phase: run the checks the plan names, tell me the result, and record "Phase N built (commit or 'uncommitted')"
        in Notes. Ask before moving to the next phase.

   - GATE: run the plan's Finalization Gate and report each check as passed or failed with its output.

   - BLOCKED: tell me what it is waiting on (Notes column) and ask me about it first.

3. When every phase is built: set the row to GATE and run the Finalization Gate. When it passes, tell me, and ask whether to commit
   and push. Set the row to DONE only after I confirm it is finished, with the date and the commits in Notes.

4. If you stop partway (I say stop, or the work needs me), leave STATUS.md saying exactly where things stand, so the next
   conversation can pick it up from this file alone.

Standing rules: commit and push only when I say so; in the phone repo (C:\Users\14698\OneDrive\Desktop\TRUELANE) commit only your
own lines, never my uncommitted work or my staged deletion of components/fleet/DriverHistoryScreen.tsx; migrations, deploys and
production SQL are mine. Never run two modules at once.
