const $ = (id) => document.getElementById(id);

async function refresh() {
  const s = await chrome.runtime.sendMessage({ type: 'status' });
  if (!s) return;
  $('aiTabs').textContent = s.aiTabs;
  $('attached').textContent = s.attached;
  $('port').textContent = s.port;
  $('err').textContent = s.paused ? '' : s.lastError || '';
  if (s.paused) {
    $('status').textContent = '已暂停：AI 无法操作浏览器';
    $('dot').style.background = 'var(--danger)';
    $('toggle').textContent = '恢复';
    $('toggle').className = 'primary';
  } else if (s.connected && s.readOnly) {
    $('status').textContent = '已连接（只读模式）';
    $('dot').style.background = '#2563eb';
    $('toggle').textContent = '全部停止';
    $('toggle').className = 'danger';
  } else {
    $('status').textContent = s.connected ? '已连接 MCP' : '未连接（MCP 未运行）';
    $('dot').style.background = s.connected ? 'var(--ok)' : 'var(--muted)';
    $('toggle').textContent = '全部停止';
    $('toggle').className = 'danger';
  }
  $('toggle').dataset.paused = s.paused ? '1' : '';
  $('readonly').dataset.on = s.readOnly ? '1' : '';
  $('readonly').textContent = s.readOnly ? '只读模式：开（仅浏览与读取）' : '只读模式：关';
  $('readonly').className = s.readOnly ? 'readonly-on' : '';
}

$('toggle').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: $('toggle').dataset.paused ? 'resume' : 'pause' });
  await refresh();
});
$('readonly').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'set-readonly', readOnly: !$('readonly').dataset.on });
  await refresh();
});
$('options').addEventListener('click', () => chrome.runtime.openOptionsPage());

void refresh();
setInterval(refresh, 1000);
