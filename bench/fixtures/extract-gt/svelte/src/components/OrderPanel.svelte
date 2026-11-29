<script lang="ts">
import Badge from "./Badge.svelte";
import { createOrderService } from "../stores/orders";
export function submitOrder(unknownDep: any) {
    // DecoyBadge.submit("ignored")
    createOrderService().submit("o_1");
    unknownDep.submit("trap");
}
</script>
<Badge />
<button>{submitOrder(null)}</button>
