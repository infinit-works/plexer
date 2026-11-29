<template>
  <LineItem @click="handleSubmit" />
</template>
<script setup lang="ts">
import LineItem from "./LineItem.vue";
import { useCart } from "../composables/useCart";
function handleSubmit(unknownDep: any) {
    // DecoyCard.checkout("ignored")
    useCart().withCurrency("USD").checkout("ord_1");
    unknownDep.checkout("trap");
}
</script>
