// Private personal publication (#2034). Keep this separate from the parser so
// web clients only need the copy pinned to their own attempt.
import { CAPABILITY_IDS, type CapabilityId } from '@knowledge/contracts/capabilities';
import { EXPERIENCE_DOMAINS, EXPERIENCE_LEVELS } from '@knowledge/contracts/identity';
import { BUILTIN_QUESTIONNAIRE_V1, parseQuestionnaire, type OnboardingCondition, type PROFILE_GOALS } from '@knowledge/contracts/onboarding';

const label = (en: string, ru: string) => ({ en, ru });
const option = (value: string, en: string, ru: string) => ({ value, label: label(en, ru) });
const goals = (...values: typeof PROFILE_GOALS[number][]): OnboardingCondition[] =>
  values.map(value => ({ questionId: 'intentions', op: 'includes', value }));

const workingTogether: OnboardingCondition[] = [
  ...goals('team-knowledge', 'meetings'),
  { questionId: 'collaborators', op: 'equals', value: 'team' },
  { questionId: 'collaborators', op: 'equals', value: 'external' },
];

const levels = [
  label('New', 'Нет опыта'), label('Familiar', 'Знаю основы'), label('Comfortable', 'Уверенно'),
  label('Advanced', 'Продвинутый уровень'), label('Expert', 'Эксперт'),
];

type Copy = ReturnType<typeof label>;
type Experience = { prompt: Copy; whenAny: OnboardingCondition[]; examples: [Copy, Copy, Copy, Copy, Copy] };
const experience: Record<typeof EXPERIENCE_DOMAINS[number], Experience> = {
  writing: {
    prompt: label('Writing and organizing knowledge', 'Тексты и организация знаний'),
    whenAny: goals('personal-knowledge', 'team-knowledge', 'research', 'publication', 'system-documentation', 'meetings'),
    examples: [
      label('I haven’t written a page yet', 'Ещё не создаю страницы'),
      label('I can format a note', 'Могу оформить заметку'),
      label('I regularly link and organize pages', 'Регулярно связываю и упорядочиваю страницы'),
      label('I customize templates and indexes', 'Настраиваю шаблоны и указатели'),
      label('I design knowledge bases and teach authors', 'Проектирую базы знаний и обучаю авторов'),
    ],
  },
  development: {
    prompt: label('Software development', 'Разработка программ'),
    whenAny: goals('software-development'),
    examples: [
      label('I haven’t written code yet', 'Ещё не пишу код'),
      label('I can run a sample program', 'Могу запустить пример программы'),
      label('I regularly build and test features', 'Регулярно пишу и тестирую код'),
      label('I customize builds and test pipelines', 'Настраиваю сборку и автоматические тесты'),
      label('I design systems and mentor developers', 'Проектирую системы и обучаю разработчиков'),
    ],
  },
  git: {
    prompt: label('Version control with Git', 'Управление версиями в Git'),
    whenAny: goals('software-development', 'system-documentation'),
    examples: [
      label('I haven’t used Git yet', 'Ещё не пользуюсь Git'),
      label('I can clone a repository', 'Могу клонировать репозиторий'),
      label('I regularly commit and merge branches', 'Регулярно делаю коммиты и сливаю ветки'),
      label('I configure hooks and branch policies', 'Настраиваю хуки и правила для веток'),
      label('I design Git workflows and teach teams', 'Разрабатываю процессы работы с Git и обучаю команды'),
    ],
  },
  ai: {
    prompt: label('Working with AI', 'Работа с ИИ'),
    whenAny: goals('ai-agents'),
    examples: [
      label('I haven’t tried an AI assistant', 'Ещё не использую ИИ-помощников'),
      label('I can ask a chatbot a question', 'Могу задать вопрос чат-боту'),
      label('I regularly check and refine AI outputs', 'Регулярно проверяю и уточняю ответы ИИ'),
      label('I configure agents and their tools', 'Настраиваю агентов и их инструменты'),
      label('I design AI workflows and train teams', 'Проектирую процессы с ИИ и обучаю команды'),
    ],
  },
  apis: {
    prompt: label('API contracts and tests', 'Контракты и тестирование API'),
    whenAny: goals('api-contracts', 'software-development'),
    examples: [
      label('I haven’t used an API yet', 'Ещё не работаю с API'),
      label('I can follow an example request', 'Могу повторить запрос по примеру'),
      label('I regularly use and test endpoints', 'Регулярно вызываю и проверяю методы API'),
      label('I customize specifications and automated tests', 'Настраиваю спецификации и автотесты'),
      label('I design APIs and teach contract design', 'Проектирую API и обучаю работе с контрактами'),
    ],
  },
  publishing: {
    prompt: label('Publishing material', 'Публикация материалов'),
    whenAny: goals('publication'),
    examples: [
      label('I haven’t published anything yet', 'Ещё ничего не публикую'),
      label('I can share a page link', 'Могу поделиться ссылкой на страницу'),
      label('I regularly publish and update pages', 'Регулярно публикую и обновляю страницы'),
      label('I configure sites and release workflows', 'Настраиваю сайты и процессы публикации'),
      label('I design publishing systems and train editors', 'Проектирую издательские системы и обучаю редакторов'),
    ],
  },
  collaboration: {
    prompt: label('Teamwork and review', 'Совместная работа и проверка'),
    whenAny: workingTogether,
    examples: [
      label('I haven’t reviewed work with others', 'Ещё не проверяю чужие материалы'),
      label('I can leave a comment', 'Могу оставить комментарий'),
      label('I regularly review proposed changes', 'Регулярно проверяю предложенные изменения'),
      label('I configure review and approval rules', 'Настраиваю правила проверки и согласования'),
      label('I design review processes and coach reviewers', 'Разрабатываю процессы проверки и обучаю рецензентов'),
    ],
  },
};

const tools: Record<CapabilityId, Copy> = {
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

const form = parseQuestionnaire({
  version: 2,
  scope: 'person',
  questions: [
    BUILTIN_QUESTIONNAIRE_V1.questions[0],
    {
      id: 'collaborators', type: 'select', key: 'collaborators',
      prompt: label('Who will you work with?', 'С кем вы будете работать?'),
      options: [
        option('solo', 'On my own', 'Самостоятельно'),
        option('team', 'With my team', 'С командой'),
        option('external', 'With external contributors', 'С внешними участниками'),
      ],
    },
    {
      id: 'responsibilities', type: 'text', key: 'responsibilities',
      prompt: label('What is your role or main task? Leave out sensitive details.', 'Чем вы занимаетесь? Не указывайте конфиденциальные данные.'),
    },
    ...EXPERIENCE_DOMAINS.map(domain => {
      const { prompt, whenAny, examples } = experience[domain];
      return {
        id: domain + '-level', type: 'scale', key: 'experience.' + domain, prompt, whenAny,
        options: EXPERIENCE_LEVELS.map((value, i) => option(value,
          levels[i]!.en + ' · ' + examples[i]!.en, levels[i]!.ru + ' · ' + examples[i]!.ru)),
      };
    }),
    {
      id: 'style', type: 'select', key: 'preferredMethodology',
      prompt: label('How would you like to start?', 'Как вы хотите начать?'),
      options: [
        option('discovery', 'Explore an open decision (Discovery)', 'Исследовать варианты решения (Discovery)'),
        option('construction', 'Implement a settled plan (Construction)', 'Реализовать готовый план (Construction)'),
        option('freeform', 'Organize as I go', 'Организовать материалы по ходу работы'),
        option('import', 'Bring in existing materials', 'Перенести готовые материалы'),
        option('blank', 'Start blank', 'Начать с чистого листа'),
      ],
    },
    ...CAPABILITY_IDS.map(id => ({
      id: id === 'git-remote' ? 'git-interest' : id + '-interest', type: 'choice', key: 'interests.' + id,
      prompt: tools[id],
      options: [
        option('essential', 'Essential', 'Необходимо'),
        option('interested', 'Interested', 'Интересно'),
        option('later', 'Later', 'Позже'),
        option('not-relevant', 'Not relevant', 'Не нужно'),
      ],
    })),
    {
      id: 'ecosystem', type: 'multiselect', key: 'ecosystem',
      prompt: label('What do you already use? Select all that apply. No connections will be made.',
        'Чем вы уже пользуетесь? Выберите все подходящие варианты. Ничего не подключится.'),
      options: [
        option('files', 'Documents and files', 'Документы и файлы'),
        option('web', 'Web pages', 'Веб-страницы'),
        option('repositories', 'Git repositories', 'Репозитории Git'),
        option('specifications', 'OpenAPI specifications', 'Спецификации OpenAPI'),
        option('clients', 'AI clients', 'ИИ-клиенты'),
        option('recordings', 'Meeting recordings', 'Записи встреч'),
      ],
    },
    {
      id: 'collaboration', type: 'select', key: 'collaboration', whenAny: workingTogether,
      prompt: label('How does your team publish work?', 'Как ваша команда публикует материалы?'),
      options: [
        option('shared', 'Authors publish their own work', 'Авторы сами публикуют материалы'),
        option('review', 'A colleague reviews before authors publish', 'Перед публикацией автором материал проверяет коллега'),
        option('publish', 'Editors review and publish for authors', 'Редакторы проверяют и публикуют материалы авторов'),
      ],
    },
    {
      id: 'theme', type: 'select', key: 'theme', prompt: label('Which theme do you prefer?', 'Какую тему вы предпочитаете?'),
      options: [option('system', 'Use device theme', 'Как на устройстве'), option('light', 'Light', 'Светлая'), option('dark', 'Dark', 'Тёмная')],
    },
    {
      id: 'density', type: 'select', key: 'density', prompt: label('How much space between items?', 'Сколько места оставлять между элементами?'),
      options: [option('compact', 'Compact', 'Меньше'), option('spacious', 'Spacious', 'Больше')],
    },
    {
      id: 'guidance', type: 'select', key: 'guidance', prompt: label('How much help would you like?', 'Сколько подсказок вам нужно?'),
      options: [
        option('steps', 'Step by step', 'Пошаговые инструкции'),
        option('hints', 'Occasional hints', 'Иногда нужны подсказки'),
        option('minimal', 'Only when I ask', 'Только по запросу'),
      ],
    },
  ],
});
if (!form) throw new Error('Invalid built-in personal questionnaire');
export const BUILTIN_QUESTIONNAIRE_V2 = form;
