/** execlog namespace (en) */
export const en: Record<string, string> = {
  // Tool call → one-line plain-language description (describeAction)
  'execlog.listFiles': 'List files',
  'execlog.listFilesPath': 'List files · {path}',
  'execlog.readFile': 'Read file {path}',
  'execlog.writeFile': 'Write file {path}',
  'execlog.editFile': 'Edit file {path}',
  'execlog.searchQuery': 'Search "{query}"',
  'execlog.searchQueryPath': 'Search "{query}" in {path}',
  'execlog.readWord': 'Read Word {path}',
  'execlog.writeWord': 'Generate Word {path}',
  'execlog.fetchUrl': 'Fetch web page {url}',
  'execlog.updateTodo': 'Update task list',
  'execlog.searchMemory': 'Search memory "{query}"',
  'execlog.writeMemory': 'Save to long-term memory',
  'execlog.readMemory': 'Read long-term memory',
  'execlog.spawnAgent': 'Spawn sub-agent: {goal}',
  'execlog.execSubtask': 'run a subtask',
  'execlog.findRuns': 'Find past runs',
  'execlog.runCommand': 'Run command',
  'execlog.readEvidence': 'Read evidence records',
  'execlog.dualReview': 'Dual-blind review',
  'execlog.confirmMemory': 'Mark memory as confirmed',
  'execlog.runSkill': 'Run skill {name}',
  // Main view
  'execlog.todoTitle': 'Task list',
  'execlog.planning': 'Planning…',
  'execlog.stepsTitle': 'Steps',
  'execlog.stepCount': '{n} steps',
  'execlog.waitingAgent': 'Waiting for the agent to start…',
  // Full text is kept in the evidence store when a result is too large (2026-12-25)
  'execlog.viewEvidence': 'View full text ({n} chars; the model only got a summary)',
  // Calls that were sent but never came back (2026-12-30): neither failed nor done
  'execlog.toolUnknown': 'outcome unknown',
  'execlog.toolUnknownSafe': 'safe to redo',
  'execlog.toolUnknownVerify': 'verify before redoing',
  'execlog.toolUnknownTip': 'The task was interrupted / cancelled while this call was in flight: it may or may not have taken effect. The hint follows the tool\'s own declaration.',
};
