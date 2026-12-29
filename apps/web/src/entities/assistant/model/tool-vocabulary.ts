// One place that decides how a tool call looks and reads, so the live trail
// and the finished transcript can never label the same call differently.
import {
  FileCode2, FilePlus2, FileText, FolderTree, Globe, LayoutList, LayoutPanelTop, LayoutTemplate, Link, ListTree, MessageCircleQuestion, Network,
  CircleDot, FileClock, Gavel, MessageSquarePlus, MessagesSquare, PenLine, Search, SearchCode, SquarePen, TicketPlus, Wand2, Wrench,
} from 'lucide-vue-next'
import type { Component } from 'vue'

interface ToolVocabulary {
  icon: Component
  /** Unmapped tools keep their identity as detail, never as a translation key. */
  identifier?: string
  /** Message key: present continuous, for a call running right now. */
  running: string
  /** Message key: past tense, for a call in the finished record. */
  done: string
  /** Message key for a question-flow tool (#425) whose call ended on a question rather than doing the thing. */
  asked?: string
  /** Message key for a failed call, where `done` would claim it happened. */
  failed?: string
}

const TOOLS: Record<string, ToolVocabulary> = {
  run_skill_script: { icon: FileCode2, running: 'scriptAccess.running', done: 'scriptAccess.done', failed: 'scriptAccess.failed' },
  search_knowledge: { icon: Search, running: 'tool.search_knowledge.running', done: 'tool.search_knowledge.done' },
  read_document: { icon: FileText, running: 'tool.read_document.running', done: 'tool.read_document.done' },
  explore_document_graph: { icon: Network, running: 'tool.explore_document_graph.running', done: 'tool.explore_document_graph.done' },
  global_overview: {
    icon: Network,
    running: 'tool.global_overview.running',
    done: 'tool.global_overview.done',
    failed: 'tool.global_overview.failed',
  },
  list_relations: {
    icon: Link,
    running: 'tool.list_relations.running',
    done: 'tool.list_relations.done',
    failed: 'tool.list_relations.failed',
  },
  edit_relations: {
    icon: SquarePen,
    running: 'tool.edit_relations.running',
    done: 'tool.edit_relations.done',
    failed: 'tool.edit_relations.failed',
  },
  // docs/features/08. Distinct from explore_document_graph on purpose: one
  // followed what pages mean to each other, this one only looked at where they
  // sit, and a reader deciding how much to trust an answer wants to know which.
  list_document_tree: { icon: FolderTree, running: 'tool.list_document_tree.running', done: 'tool.list_document_tree.done' },
  // Issue #69. Not LayoutTemplate: that is render_component's, and a reader
  // should not take "looked at the page templates" for "showed a component".
  list_templates: { icon: LayoutList, running: 'tool.list_templates.running', done: 'tool.list_templates.done' },
  get_template: { icon: LayoutPanelTop, running: 'tool.get_template.running', done: 'tool.get_template.done' },
  // #339. Its own verb: an answer resting on what people said in a chat is a
  // different kind of evidence from one resting on a page.
  list_sessions: { icon: MessagesSquare, running: 'tool.list_sessions.running', done: 'tool.list_sessions.done' },
  search_sessions: { icon: Search, running: 'tool.search_sessions.running', done: 'tool.search_sessions.done' },
  read_session: { icon: FileClock, running: 'tool.read_session.running', done: 'tool.read_session.done' },
  search_chat: { icon: MessagesSquare, running: 'tool.search_chat.running', done: 'tool.search_chat.done' },
  render_component: { icon: LayoutTemplate, running: 'tool.render_component.running', done: 'tool.render_component.done' },
  move_document: {
    icon: FolderTree,
    running: 'tool.move_document.running',
    done: 'tool.move_document.done',
    failed: 'tool.move_document.failed',
  },
  create_document: { icon: FilePlus2, running: 'tool.create_document.running', done: 'tool.create_document.done' },
  read_merge_request: { icon: FileText, running: 'tool.read_merge_request.running', done: 'tool.read_merge_request.done' },
  resolve_merge_conflicts: { icon: SquarePen, running: 'tool.resolve_merge_conflicts.running', done: 'tool.resolve_merge_conflicts.done' },
  propose_update: { icon: SquarePen, running: 'tool.propose_update.running', done: 'tool.propose_update.done' },
  // docs/features/34. Not SquarePen: that one opens a merge request, this one
  // only writes a suggestion into the open editor — the reader should not
  // mistake one for the other.
  edit_draft: { icon: PenLine, running: 'tool.edit_draft.running', done: 'tool.edit_draft.done' },
  ask_user: { icon: MessageCircleQuestion, running: 'tool.ask_user.running', done: 'tool.ask_user.done' },
  // #425. Flow tools: a call missing what it needs asks instead of writing, so
  // the record has a third verb — "asked about it" is not "did it".
  capture_decision: {
    icon: Gavel,
    running: 'tool.capture_decision.running',
    done: 'tool.capture_decision.done',
    asked: 'tool.capture_decision.asked',
    failed: 'tool.capture_decision.failed',
  },
  mark_outdated: {
    icon: FileClock,
    running: 'tool.mark_outdated.running',
    done: 'tool.mark_outdated.done',
    asked: 'tool.mark_outdated.asked',
    failed: 'tool.mark_outdated.failed',
  },
  request_agent_mode: { icon: Wand2, running: 'tool.request_agent_mode.running', done: 'tool.request_agent_mode.done' },
  // docs/features/25. Two verbs, not one: "searched the web" and "read a page"
  // are different amounts of trust to have spent.
  web_search: { icon: Globe, running: 'tool.web_search.running', done: 'tool.web_search.done' },
  web_fetch: { icon: Link, running: 'tool.web_fetch.running', done: 'tool.web_fetch.done', failed: 'tool.web_fetch.failed' },
  // docs/features/31. Four verbs again, for the same reason: listing a tree,
  // searching, reading an outline and reading a file are different amounts of
  // a repository looked at, and the trail is where a reader sees which.
  code_tree: { icon: FolderTree, running: 'tool.code_tree.running', done: 'tool.code_tree.done' },
  code_search: { icon: SearchCode, running: 'tool.code_search.running', done: 'tool.code_search.done' },
  code_outline: { icon: ListTree, running: 'tool.code_outline.running', done: 'tool.code_outline.done' },
  code_read: { icon: FileCode2, running: 'tool.code_read.running', done: 'tool.code_read.done' },
  // docs/features/32. The two writes get their own verbs and their own icons
  // deliberately: "opened an issue" and "commented on an issue" are things that
  // happened outside this workspace and cannot be taken back, and the trail is
  // the only place a reader finds out that they did.
  board_read: { icon: LayoutList, running: 'tool.board_read.running', done: 'tool.board_read.done', failed: 'tool.board_read.failed' },
  board_save: { icon: SquarePen, running: 'tool.board_save.running', done: 'tool.board_save.done', failed: 'tool.board_save.failed' },
  task_list: { icon: CircleDot, running: 'tool.task_list.running', done: 'tool.task_list.done' },
  task_read: { icon: CircleDot, running: 'tool.task_read.running', done: 'tool.task_read.done' },
  task_create: { icon: TicketPlus, running: 'tool.task_create.running', done: 'tool.task_create.done' },
  task_comment: { icon: MessageSquarePlus, running: 'tool.task_comment.running', done: 'tool.task_comment.done' },
}

export function toolVocabulary(tool: string): ToolVocabulary {
  if (Object.hasOwn(TOOLS, tool)) return TOOLS[tool]!
  return {
    icon: Wrench,
    identifier: tool,
    running: 'tool.unknown.running',
    done: 'tool.unknown.done',
    failed: 'tool.unknown.failed',
  }
}

export function finishedToolKey(tool: string, ok: boolean, asked = false): string {
  const v = toolVocabulary(tool)
  if (!ok && v.failed) return v.failed
  return asked && v.asked ? v.asked : v.done
}
