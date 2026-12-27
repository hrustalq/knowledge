import type { CapabilityId } from '@knowledge/contracts/capabilities';

const label = (en: string, ru: string) => ({ en, ru });

// Older pinned questionnaires may lack a prompt for a recommended tool.
export const TOOL_LABELS: Record<CapabilityId, ReturnType<typeof label>> = {
  'page-writing': label('Write pages', 'Создание страниц'),
  'page-templates': label('Page templates', 'Шаблоны страниц'),
  'project-blueprints': label('Project blueprints', 'Шаблоны проектов'),
  'file-import': label('Import files', 'Импорт файлов'),
  'web-sources': label('Link web sources', 'Подключение веб-источников'),
  search: label('Search pages', 'Поиск по страницам'),
  'knowledge-graph': label('Knowledge graph', 'Граф знаний'),
  'assisted-research': label('AI-assisted research', 'Исследования с ИИ'),
  'decision-capture': label('Record decisions', 'Фиксация решений'),
  'git-remote': label('Git remote access', 'Удалённый доступ по Git'),
  'repository-import': label('Import repositories', 'Импорт репозиториев'),
  'architecture-diagrams': label('Architecture diagrams', 'Архитектурные диаграммы'),
  'api-reference': label('API reference', 'Справочник API'),
  'api-testing': label('API testing', 'Тестирование API'),
  'test-fixtures': label('Test fixtures', 'Тестовые данные'),
  'page-comments': label('Page comments', 'Комментарии на страницах'),
  'merge-review': label('Review merge requests', 'Проверка запросов на слияние'),
  'knowledge-health': label('Knowledge health checks', 'Проверка качества базы знаний'),
  'conflict-resolution': label('Resolve conflicting information', 'Устранение противоречий'),
  'ai-chat': label('Chat with AI', 'Чат с ИИ'),
  'connected-clients': label('Connect AI clients', 'Подключение ИИ-клиентов'),
  'agent-runs': label('Run agents', 'Запуск агентов'),
  'agent-memory': label('Agent memory', 'Память агентов'),
  workflows: label('Automate workflows', 'Автоматизация процессов'),
  'personal-notes': label('Personal notes', 'Личные заметки'),
  'workspace-recordings': label('Workspace recordings', 'Записи рабочего пространства'),
  'share-links': label('Share links', 'Ссылки для общего доступа'),
  'published-sites': label('Publish sites', 'Публикация сайтов'),
  export: label('Export content', 'Экспорт материалов'),
  'usage-analytics': label('Usage analytics', 'Статистика использования'),
  'search-gaps': label('Find gaps in search results', 'Поиск пробелов в результатах поиска'),
};
