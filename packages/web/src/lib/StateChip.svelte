<script lang="ts">
  import type { ProjectState } from "@ringi/core";
  import { STATE_TONE, stateLabel } from "./labels.ts";

  let { state }: { state: ProjectState } = $props();
</script>

<span class="chip tone-{STATE_TONE[state]}">{stateLabel(state)}</span>
