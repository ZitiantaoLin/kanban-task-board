import { useEffect, useState } from 'react'
import {
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  closestCorners,
  type DragEndEvent,
  DragOverlay,
  type DragStartEvent,
} from '@dnd-kit/core'
import { useDroppable, useDraggable } from '@dnd-kit/core'
import { supabase } from './supabaseClient'
import './App.css'

type Task = {
  id: string
  title: string
  description: string | null
  status: string
  priority: string
  due_date: string | null
  position: number
  created_at: string
}

type Label = {
  id: string
  name: string
  color: string
}

const COLUMNS = [
  { key: 'todo', label: 'To Do' },
  { key: 'in_progress', label: 'In Progress' },
  { key: 'in_review', label: 'In Review' },
  { key: 'done', label: 'Done' },
]

// 标签可选颜色
const LABEL_COLORS = [
  '#dc2626', '#d97706', '#16a34a', '#2563eb',
  '#7c3aed', '#db2777', '#0891b2', '#6b7280',
]

function getDueStatus(dueDate: string | null): 'overdue' | 'soon' | 'normal' | null {
  if (!dueDate) return null
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const due = new Date(dueDate + 'T00:00:00')
  const diffDays = Math.round((due.getTime() - today.getTime()) / 86400000)
  if (diffDays < 0) return 'overdue'
  if (diffDays <= 3) return 'soon'
  return 'normal'
}

function formatDate(dueDate: string): string {
  const d = new Date(dueDate + 'T00:00:00')
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

export default function App() {
  const [tasks, setTasks] = useState<Task[]>([])
  const [labels, setLabels] = useState<Label[]>([])
  // taskLabels: 任务id -> 标签id数组
  const [taskLabels, setTaskLabels] = useState<Record<string, string[]>>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [activeTask, setActiveTask] = useState<Task | null>(null)

  // 搜索 / 筛选状态
  const [search, setSearch] = useState('')
  const [priorityFilter, setPriorityFilter] = useState('all')
  const [labelFilter, setLabelFilter] = useState('all')

  // 新任务表单状态
  const [showForm, setShowForm] = useState(false)
  const [newTitle, setNewTitle] = useState('')
  const [newDesc, setNewDesc] = useState('')
  const [newPriority, setNewPriority] = useState('normal')
  const [newDueDate, setNewDueDate] = useState('')
  const [newTaskLabels, setNewTaskLabels] = useState<string[]>([])
  const [saving, setSaving] = useState(false)

  // 标签管理弹窗状态
  const [showLabelManager, setShowLabelManager] = useState(false)
  const [newLabelName, setNewLabelName] = useState('')
  const [newLabelColor, setNewLabelColor] = useState(LABEL_COLORS[0])

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } })
  )

  useEffect(() => {
    init()
  }, [])

  async function init() {
    try {
      setLoading(true)
      setError(null)
      const { data: sessionData } = await supabase.auth.getSession()
      if (!sessionData.session) {
        const { error: signInError } = await supabase.auth.signInAnonymously()
        if (signInError) throw signInError
      }
      await Promise.all([fetchTasks(), fetchLabels(), fetchTaskLabels()])
    } catch (e: any) {
      setError(e.message ?? 'Failed to initialize')
    } finally {
      setLoading(false)
    }
  }

  async function fetchTasks() {
    const { data, error } = await supabase
      .from('tasks')
      .select('*')
      .order('position', { ascending: true })
    if (error) throw error
    setTasks(data ?? [])
  }

  async function fetchLabels() {
    const { data, error } = await supabase
      .from('labels')
      .select('*')
      .order('created_at', { ascending: true })
    if (error) throw error
    setLabels(data ?? [])
  }

  async function fetchTaskLabels() {
    const { data, error } = await supabase.from('task_labels').select('*')
    if (error) throw error
    const map: Record<string, string[]> = {}
    ;(data ?? []).forEach((row: any) => {
      if (!map[row.task_id]) map[row.task_id] = []
      map[row.task_id].push(row.label_id)
    })
    setTaskLabels(map)
  }

  // 创建标签
  async function createLabel() {
    if (!newLabelName.trim()) return
    try {
      const { data, error } = await supabase
        .from('labels')
        .insert({ name: newLabelName.trim(), color: newLabelColor })
        .select()
        .single()
      if (error) throw error
      setLabels((prev) => [...prev, data])
      setNewLabelName('')
      setNewLabelColor(LABEL_COLORS[0])
    } catch (e: any) {
      setError(e.message ?? 'Failed to create label')
    }
  }

  // 删除标签
  async function deleteLabel(id: string) {
    const prev = labels
    setLabels((p) => p.filter((l) => l.id !== id))
    const { error } = await supabase.from('labels').delete().eq('id', id)
    if (error) {
      setLabels(prev)
      setError('Failed to delete label.')
    } else {
      // 同步清理本地关联
      setTaskLabels((p) => {
        const next: Record<string, string[]> = {}
        Object.entries(p).forEach(([tid, lids]) => {
          next[tid] = lids.filter((l) => l !== id)
        })
        return next
      })
    }
  }

  // 创建任务(含标签关联)
  async function createTask() {
    if (!newTitle.trim()) return
    try {
      setSaving(true)
      const maxPos = tasks
        .filter((t) => t.status === 'todo')
        .reduce((m, t) => Math.max(m, t.position), 0)

      const { data, error } = await supabase
        .from('tasks')
        .insert({
          title: newTitle.trim(),
          description: newDesc.trim() || null,
          priority: newPriority,
          due_date: newDueDate || null,
          status: 'todo',
          position: maxPos + 1,
        })
        .select()
        .single()

      if (error) throw error

      // 写入标签关联
      if (newTaskLabels.length > 0) {
        const rows = newTaskLabels.map((labelId) => ({
          task_id: data.id,
          label_id: labelId,
        }))
        const { error: linkError } = await supabase.from('task_labels').insert(rows)
        if (linkError) throw linkError
        setTaskLabels((prev) => ({ ...prev, [data.id]: [...newTaskLabels] }))
      }

      setTasks((prev) => [...prev, data])
      setNewTitle('')
      setNewDesc('')
      setNewPriority('normal')
      setNewDueDate('')
      setNewTaskLabels([])
      setShowForm(false)
    } catch (e: any) {
      setError(e.message ?? 'Failed to create task')
    } finally {
      setSaving(false)
    }
  }

  function toggleNewTaskLabel(labelId: string) {
    setNewTaskLabels((prev) =>
      prev.includes(labelId)
        ? prev.filter((l) => l !== labelId)
        : [...prev, labelId]
    )
  }

  function handleDragStart(event: DragStartEvent) {
    const task = tasks.find((t) => t.id === event.active.id)
    setActiveTask(task ?? null)
  }

  async function handleDragEnd(event: DragEndEvent) {
    setActiveTask(null)
    const { active, over } = event
    if (!over) return

    const taskId = active.id as string
    const newStatus = over.id as string
    const task = tasks.find((t) => t.id === taskId)
    if (!task || task.status === newStatus) return

    const prevStatus = task.status
    setTasks((prev) =>
      prev.map((t) => (t.id === taskId ? { ...t, status: newStatus } : t))
    )

    const { error } = await supabase
      .from('tasks')
      .update({ status: newStatus })
      .eq('id', taskId)

    if (error) {
      setTasks((prev) =>
        prev.map((t) => (t.id === taskId ? { ...t, status: prevStatus } : t))
      )
      setError('Failed to move task, reverted.')
    }
  }

  // 删除任务(乐观更新 + 失败回滚)
  async function deleteTask(taskId: string) {
    const prevTasks = tasks
    const prevTaskLabels = taskLabels
    // 乐观更新:界面立即移除
    setTasks((prev) => prev.filter((t) => t.id !== taskId))
    setTaskLabels((prev) => {
      const next = { ...prev }
      delete next[taskId]
      return next
    })

    const { error } = await supabase.from('tasks').delete().eq('id', taskId)
    // 失败回滚
    if (error) {
      setTasks(prevTasks)
      setTaskLabels(prevTaskLabels)
      setError('Failed to delete task, reverted.')
    }
  }

  // 查标签对象
  function labelsForTask(taskId: string): Label[] {
    const ids = taskLabels[taskId] ?? []
    return labels.filter((l) => ids.includes(l.id))
  }

  // 应用搜索 + 优先级 + 标签筛选
  const filteredTasks = tasks.filter((t) => {
    const matchSearch = t.title.toLowerCase().includes(search.trim().toLowerCase())
    const matchPriority = priorityFilter === 'all' || t.priority === priorityFilter
    const matchLabel =
      labelFilter === 'all' || (taskLabels[t.id] ?? []).includes(labelFilter)
    return matchSearch && matchPriority && matchLabel
  })

  const isFiltering =
    search.trim() !== '' || priorityFilter !== 'all' || labelFilter !== 'all'

  const totalCount = tasks.length
  const doneCount = tasks.filter((t) => t.status === 'done').length
  const overdueCount = tasks.filter(
    (t) => t.status !== 'done' && getDueStatus(t.due_date) === 'overdue'
  ).length

  if (loading) {
    return <div className="center-screen">Loading your board…</div>
  }

  if (error && tasks.length === 0) {
    return (
      <div className="center-screen">
        <p style={{ color: 'var(--prio-high)' }}>Something went wrong: {error}</p>
        <button className="btn-primary" onClick={init} style={{ marginTop: 12 }}>
          Retry
        </button>
      </div>
    )
  }

  return (
    <div className="app">
      <header className="app-header">
        <div>
          <h1>My Board</h1>
          <div className="stats">
            <span className="stat">
              <strong>{totalCount}</strong> total
            </span>
            <span className="stat">
              <strong>{doneCount}</strong> done
            </span>
            <span className={`stat ${overdueCount > 0 ? 'stat-alert' : ''}`}>
              <strong>{overdueCount}</strong> overdue
            </span>
          </div>
        </div>
        <div className="header-actions">
          <button className="btn-ghost" onClick={() => setShowLabelManager(true)}>
            Manage Labels
          </button>
          <button className="btn-primary" onClick={() => setShowForm(true)}>
            + New Task
          </button>
        </div>
      </header>

      <div className="toolbar">
        <div className="search-wrap">
          <svg className="search-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="11" cy="11" r="7" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
          <input
            className="search-input"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search tasks…"
          />
          {search && (
            <button className="search-clear" onClick={() => setSearch('')}>
              ✕
            </button>
          )}
        </div>

        <select
          className="filter-select"
          value={priorityFilter}
          onChange={(e) => setPriorityFilter(e.target.value)}
        >
          <option value="all">All priorities</option>
          <option value="high">High</option>
          <option value="normal">Normal</option>
          <option value="low">Low</option>
        </select>

        <select
          className="filter-select"
          value={labelFilter}
          onChange={(e) => setLabelFilter(e.target.value)}
        >
          <option value="all">All labels</option>
          {labels.map((l) => (
            <option key={l.id} value={l.id}>
              {l.name}
            </option>
          ))}
        </select>

        {isFiltering && (
          <span className="filter-result">
            {filteredTasks.length} match{filteredTasks.length !== 1 ? 'es' : ''}
          </span>
        )}
      </div>

      <DndContext
        sensors={sensors}
        collisionDetection={closestCorners}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
      >
        <div className="board">
          {COLUMNS.map((col) => (
            <Column
              key={col.key}
              col={col}
              tasks={filteredTasks.filter((t) => t.status === col.key)}
              isFiltering={isFiltering}
              labelsForTask={labelsForTask}
              onDelete={deleteTask}
            />
          ))}
        </div>

        <DragOverlay>
          {activeTask ? (
            <CardView task={activeTask} dragging labels={labelsForTask(activeTask.id)} />
          ) : null}
        </DragOverlay>
      </DndContext>

      {/* 新任务弹窗 */}
      {showForm && (
        <div className="modal-overlay" onClick={() => setShowForm(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>New Task</h2>
            <label className="field-label">Title *</label>
            <input
              className="text-input"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder="What needs to be done?"
              autoFocus
            />
            <label className="field-label">Description</label>
            <textarea
              className="text-input"
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
              placeholder="Add more detail (optional)"
              rows={3}
            />
            <div className="field-row">
              <div className="field-col">
                <label className="field-label">Priority</label>
                <select
                  className="text-input"
                  value={newPriority}
                  onChange={(e) => setNewPriority(e.target.value)}
                >
                  <option value="low">Low</option>
                  <option value="normal">Normal</option>
                  <option value="high">High</option>
                </select>
              </div>
              <div className="field-col">
                <label className="field-label">Due Date</label>
                <input
                  type="date"
                  className="text-input"
                  value={newDueDate}
                  onChange={(e) => setNewDueDate(e.target.value)}
                />
              </div>
            </div>

            {labels.length > 0 && (
              <>
                <label className="field-label">Labels</label>
                <div className="label-picker">
                  {labels.map((l) => {
                    const selected = newTaskLabels.includes(l.id)
                    return (
                      <button
                        key={l.id}
                        className={`label-chip ${selected ? 'label-chip-on' : ''}`}
                        style={
                          selected
                            ? { background: l.color, borderColor: l.color, color: '#fff' }
                            : { borderColor: l.color, color: l.color }
                        }
                        onClick={() => toggleNewTaskLabel(l.id)}
                      >
                        {l.name}
                      </button>
                    )
                  })}
                </div>
              </>
            )}

            <div className="modal-actions">
              <button className="btn-ghost" onClick={() => setShowForm(false)}>
                Cancel
              </button>
              <button
                className="btn-primary"
                onClick={createTask}
                disabled={saving || !newTitle.trim()}
              >
                {saving ? 'Saving…' : 'Create'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 标签管理弹窗 */}
      {showLabelManager && (
        <div className="modal-overlay" onClick={() => setShowLabelManager(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>Manage Labels</h2>

            <label className="field-label">New Label</label>
            <input
              className="text-input"
              value={newLabelName}
              onChange={(e) => setNewLabelName(e.target.value)}
              placeholder="e.g. Bug, Feature, Design"
            />
            <label className="field-label">Color</label>
            <div className="color-picker">
              {LABEL_COLORS.map((c) => (
                <button
                  key={c}
                  className={`color-dot ${newLabelColor === c ? 'color-dot-on' : ''}`}
                  style={{ background: c }}
                  onClick={() => setNewLabelColor(c)}
                />
              ))}
            </div>
            <button
              className="btn-primary"
              style={{ marginTop: 14 }}
              onClick={createLabel}
              disabled={!newLabelName.trim()}
            >
              Add Label
            </button>

            {labels.length > 0 && (
              <>
                <label className="field-label" style={{ marginTop: 20 }}>
                  Existing Labels
                </label>
                <div className="label-list">
                  {labels.map((l) => (
                    <div className="label-list-item" key={l.id}>
                      <span className="label-chip-static" style={{ background: l.color }}>
                        {l.name}
                      </span>
                      <button className="label-delete" onClick={() => deleteLabel(l.id)}>
                        Remove
                      </button>
                    </div>
                  ))}
                </div>
              </>
            )}

            <div className="modal-actions">
              <button className="btn-ghost" onClick={() => setShowLabelManager(false)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function Column({
  col,
  tasks,
  isFiltering,
  labelsForTask,
  onDelete,
}: {
  col: { key: string; label: string }
  tasks: Task[]
  isFiltering: boolean
  labelsForTask: (taskId: string) => Label[]
  onDelete: (taskId: string) => void
}) {
  const { setNodeRef, isOver } = useDroppable({ id: col.key })

  return (
    <div className="column">
      <div className="column-header">
        <span className="column-dot" style={{ background: `var(--${col.key})` }} />
        <span className="column-title">{col.label}</span>
        <span className="column-count">{tasks.length}</span>
      </div>
      <div
        ref={setNodeRef}
        className={`column-body ${isOver ? 'column-body-over' : ''}`}
      >
        {tasks.length === 0 ? (
          <div className="empty-state">
            {isFiltering ? 'No matches' : 'No tasks yet'}
          </div>
        ) : (
          tasks.map((task) => (
            <DraggableCard
              key={task.id}
              task={task}
              labels={labelsForTask(task.id)}
              onDelete={onDelete}
            />
          ))
        )}
      </div>
    </div>
  )
}

function DraggableCard({
  task,
  labels,
  onDelete,
}: {
  task: Task
  labels: Label[]
  onDelete: (taskId: string) => void
}) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: task.id,
  })

  // 点删除时阻止触发拖拽,并弹确认
  function handleDelete(e: React.MouseEvent) {
    e.stopPropagation()
    if (window.confirm(`Delete "${task.title}"?`)) {
      onDelete(task.id)
    }
  }

  return (
    <div
      ref={setNodeRef}
      className="card"
      style={{ opacity: isDragging ? 0.4 : 1 }}
    >
      {/* 删除按钮:不绑定拖拽监听,避免点击被当成拖拽 */}
      <button
        className="card-delete"
        onClick={handleDelete}
        onPointerDown={(e) => e.stopPropagation()}
        aria-label="Delete task"
      >
        ✕
      </button>
      {/* 拖拽监听只挂在内容区 */}
      <div {...listeners} {...attributes} className="card-drag-area">
        <CardView task={task} labels={labels} />
      </div>
    </div>
  )
}

function CardView({
  task,
  labels,
  dragging,
}: {
  task: Task
  labels: Label[]
  dragging?: boolean
}) {
  const dueStatus = getDueStatus(task.due_date)

  return (
    <div className={dragging ? 'card card-overlay' : ''}>
      {labels.length > 0 && (
        <div className="card-labels">
          {labels.map((l) => (
            <span
              key={l.id}
              className="card-label"
              style={{ background: l.color }}
            >
              {l.name}
            </span>
          ))}
        </div>
      )}
      <div className="card-title">{task.title}</div>
      {task.description && <div className="card-desc">{task.description}</div>}
      <div className="card-meta">
        <span className={`prio-pill prio-${task.priority}`}>
          {task.priority}
        </span>
        {task.due_date && (
          <span className={`due-badge due-${dueStatus}`}>
            {dueStatus === 'overdue' ? 'Overdue · ' : ''}
            {formatDate(task.due_date)}
          </span>
        )}
      </div>
    </div>
  )
}