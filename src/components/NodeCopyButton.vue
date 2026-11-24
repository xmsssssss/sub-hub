<template>
  <button type="button" class="node-copy-button" :title="label" :aria-label="label" :disabled="copying" @click="copyNode">
    <Loader2 v-if="copying" :size="14" class="animate-spin" />
    <Check v-else-if="copied" :size="14" />
    <Copy v-else :size="14" />
  </button>
  <span class="copy-status" role="status">{{ copied }}</span>
</template>

<script setup>
import { computed, onBeforeUnmount, ref } from 'vue';
import { Check, Copy, Loader2 } from 'lucide-vue-next';
import api from '../api';
import { copyToClipboard } from '../utils/clipboard';

const props = defineProps({ nodeId: { type: String, required: true } });
const copying = ref(false);
const copied = ref('');
const label = computed(() => copied.value || '复制节点');
let resetTimer;

async function copyNode() {
  clearTimeout(resetTimer);
  copied.value = '';
  copying.value = true;
  try {
    const { format, content } = await api.get(`/nodes/${encodeURIComponent(props.nodeId)}/share`);
    if (!await copyToClipboard(content)) throw new Error('浏览器未允许写入剪贴板');
    copied.value = format === 'uri' ? '已复制节点链接' : '已复制 Mihomo 节点 YAML';
    resetTimer = setTimeout(() => { copied.value = ''; }, 2000);
  } catch (error) {
    alert(`复制节点失败：${error.message}`);
  } finally {
    copying.value = false;
  }
}

onBeforeUnmount(() => clearTimeout(resetTimer));
</script>

<style scoped>
.node-copy-button {
  display: inline-grid;
  place-items: center;
  width: 26px;
  height: 26px;
  background: transparent;
  color: var(--text-muted);
  border: 0;
  border-radius: 6px;
  cursor: pointer;
}

.node-copy-button:hover {
  background: var(--bg-card-subtle);
  color: var(--text-main);
}

.copy-status {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
</style>
