<script setup lang="ts">
export function formatPrice(n: number): string {
    return `$${n}`;
}
</script>
<template><span>{{ formatPrice(10) }}</span></template>
