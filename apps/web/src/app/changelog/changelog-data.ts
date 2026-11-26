export interface ChangelogChange {
  section: string;
  href?: string;
  tag: 'UI' | 'FEATURE' | 'DATA' | 'FIX';
  text: {
    en: string;
    ru: string;
  };
}

export interface ChangelogRelease {
  version: string;
  /** Shown instead of `v{version}` for entries that are not a game version. */
  label?: {
    en: string;
    ru: string;
  };
  history?: true;
  date: string;
  client: string;
  clientRu: string;
  summary: {
    en: string;
    ru: string;
  };
  changes: ChangelogChange[];
}

export const CHANGELOG_DATA: ChangelogRelease[] = [
  {
    version: 'titan-calculator',
    label: { en: 'Titan Calculator', ru: 'Калькулятор Titan' },
    date: '09.11.2026',
    client: 'Tools',
    clientRu: 'Инструменты',
    summary: {
      en: 'Titan Calculator is now available in Tools. Use a damage parse to compare Titan stat combinations for your build.',
      ru: 'В разделе «Инструменты» вышел калькулятор Titan. Он сравнивает комбинации Titan-статов для вашего билда по замеру урона.',
    },
    changes: [{
      section: 'Titan Calculator',
      href: '/tools/titan/',
      tag: 'FEATURE',
      text: {
        en: 'Import screenshots or enter damage values manually. The calculator accounts for your current Titan bonuses, ranks valid combinations by projected damage and lets you compare them with your own set.',
        ru: 'Загрузите скриншоты или введите урон вручную. Калькулятор учитывает текущие бонусы Titan, ранжирует допустимые комбинации по прогнозируемому урону и позволяет сравнить их со своим набором.',
      },
    }],
  },
  {
    version: "6.4.1",
    date: "29.10.2026",
    client: "Global Live",
    clientRu: "Глобал Live",
    summary: {
      en: "Added the Datamine Raids page, released Live Capture 2.2.0 with fixed data collection, switched game data to the Global Live client and opened the source code.",
      ru: "Добавлена страница рейдов в Датамайне, вышел Live Capture 2.2.0 с исправленным сбором данных, игровые данные переведены на клиент Global Live, исходный код открыт."
    },
    changes: [
      {
        section: "Raids",
        tag: "FEATURE",
        text: {
          en: "New Raids page in Datamine: Original and MMO raid catalogs with boss mechanics, entry requirements, rewards, availability windows and boss stats. Season leaderboards show team cards or a list, overall and regional places, a cross-region comparison and ranking title rewards.",
          ru: "Новая страница рейдов в Датамайне: каталоги рейдов Original и MMO с механиками боссов, требованиями для входа, наградами, окнами доступности и характеристиками боссов. Сезонные рейтинги показывают карточки команд или список, общие и региональные места, сравнение регионов и титулы за рейтинг."
        }
      },
      {
        section: "Live Capture",
        tag: "FIX",
        text: {
          en: "ToF Hub Live Capture 2.2.0 fixes the known problems with collecting data from the game, including matrices that sometimes did not appear on the build card.",
          ru: "ToF Hub Live Capture 2.2.0 исправляет известные проблемы со сбором данных из игры, в том числе матрицы, которые иногда не появлялись в карточке билда."
        }
      },
      {
        section: "Hub & Site",
        tag: "DATA",
        text: {
          en: "Game data now comes from the Global Live client.",
          ru: "Игровые данные теперь берутся из клиента Global Live."
        }
      },
      {
        section: "Site",
        tag: "UI",
        text: {
          en: "The site's source code is public. The contribution page explains how to build your own copy from an installed game version; the footer, ToF resources and Privacy pages were reworked.",
          ru: "Исходный код сайта открыт. На странице помощи проекту описано, как собрать свою копию из установленной версии игры; переработаны футер, ресурсы ToF и страница конфиденциальности."
        }
      }
    ]
  },
  {
    version: "6.4.10",
    date: "17.10.2026",
    client: "Korea Dev 2",
    clientRu: "Корея Dev 2",
    summary: {
      en: "Updated the dataset to 6.4.10, added the main hub and version history, and corrected MMO data processing.",
      ru: "Обновлены данные до 6.4.10, добавлены главный хаб и история версий, исправлена обработка данных MMO."
    },
    changes: [
      {
        section: "Hub & Site",
        tag: "UI",
        text: {
          en: "Added the main hub with Info, Tools and Datamine shortcuts. Version branches are grouped separately; history and patcher instructions open in dialogs.",
          ru: "Добавлен главный хаб с переходами в Инфо, Инструменты и Датамайн. Ветки версий разделены на группы; история и инструкция патчера открываются в отдельных окнах."
        }
      },
      {
        section: "Hub & Site",
        tag: "FEATURE",
        text: {
          en: "Added database-backed version observations, automatic China launcher detection and a patcher download for fresh installs or branch switching. Recent updates show hours and minutes.",
          ru: "Добавлены сохранение истории версий в БД, автоматическое определение китайского лаунчера и скачивание патчера для установки с нуля или смены ветки. Для недавних обновлений показываются часы и минуты."
        }
      },
      {
        section: "Bestiary & FCE",
        tag: "DATA",
        text: {
          en: "Added Devourer's mechanics and card, including its preview on the Datamine hub. Boss cards are generated by the pipeline; the MMO S1 and S2 rosters are preserved.",
          ru: "Добавлены механики и карточка Devourer, включая превью на хабе Датамайна. Карточки боссов формируются пайплайном; сохранены составы MMO-сезонов S1 и S2."
        }
      },
      {
        section: "OOW",
        tag: "FIX",
        text: {
          en: "Corrected MMO round and enemy references and regional season dates. Missing season floors are no longer copied from another season.",
          ru: "Исправлены привязки раундов и противников MMO, а также региональные даты сезонов. Отсутствующие этажи больше не копируются из другого сезона."
        }
      },
      {
        section: "Items",
        tag: "FIX",
        text: {
          en: "Added a separate gold quality for MMO food in the pipeline, cards and rarity filter.",
          ru: "Для еды MMO добавлено отдельное золотое качество в пайплайне, карточках и фильтре редкости."
        }
      },
      {
        section: "Site",
        tag: "UI",
        text: {
          en: "Updated Privacy and contribution instructions for ToF Exporter, with a regular update taking about 30 minutes. Footer pages now use the main hub navigation.",
          ru: "Обновлены Privacy и инструкция по передаче данных через ToF Exporter: регулярное обновление занимает около 30 минут. Страницы из футера используют навигацию главного хаба."
        }
      }
    ]
  },
  {
    version: "6.3.9",
    date: "31.08.2026",
    client: "Korea Dev 1",
    clientRu: "Корея Dev 1",
    summary: {
      en: "Major visual & architectural overhaul: Origin of War redesign, Bygone Phantasm scaling curves, universal enemy linking, global UI polish, and item assets binding.",
      ru: "Масштабное визуальное и техническое обновление: редизайн Истоков войны, кривые масштабирования Былого фантазма, сквозная привязка противников, общий редизайн страниц и привязка картинок к предметам."
    },
    changes: [
      {
        section: "OOW",
        tag: "UI",
        text: {
          en: "Complete visual overhaul of Origin of War: progressive image loading, WebP asset optimization, responsive season cards, and deep-link affix breakdown.",
          ru: "Полный визуальный редизайн Истоков войны: прогрессивная загрузка картинок, WebP-оптимизация, адаптивные карточки сезонов и детальный разбор аффиксов."
        }
      },
      {
        section: "Bygone",
        tag: "FEATURE",
        text: {
          en: "Added interactive Bygone Phantasm floor scaling charts (HP / ATK / Powercreep step growth) for all 584 floors, range navigator presets, and weakness indicators.",
          ru: "Добавлены интерактивные графики масштабирования Былого фантазма (HP / ATK / шаг пауэркрипа) для всех 584 этажей, пресеты диапазонов и индикаторы уязвимостей."
        }
      },
      {
        section: "Bestiary & FCE",
        tag: "DATA",
        text: {
          en: "Refined end-to-end monster taxonomy and boss cross-linking across Bestiary, OOW, FCE, and Sequential Phantasm with high-resolution portraits and combat formulas.",
          ru: "Доработана сквозная привязка противников и боссов по всем разделам (Бестиарий, OOW, FCE, Последовательный бой) с качественными портретами и формулами."
        }
      },
      {
        section: "Items",
        tag: "FIX",
        text: {
          en: "Bound icon media assets to item database with hover zoom portal; cleaned leading and trailing formatting artifacts across all 900+ translated item names.",
          ru: "Привязаны иконки ко всем предметам с быстрым предпросмотром при наведении; очищены паразитные символы (ноты, тире, кавычки) в названиях более 900 предметов."
        }
      },
      {
        section: "Hub & Site",
        tag: "UI",
        text: {
          en: "Unified premium dark design system across all pages, enhanced hub card widgets with weakness pills and sparklines, and updated community spreadsheet links.",
          ru: "Обновлён дизайн всех страниц и карточек датамайн-хаба (добавлены плашки уязвимостей и спарклайны), обновлены внешние ссылки на таблицы сообщества."
        }
      }
    ]
  },
  {
    version: "6.3.0",
    date: "21.08.2026",
    client: "Korea Dev 1",
    clientRu: "Корея Dev 1",
    summary: {
      en: "Updated Datamine data for version 6.3.0.",
      ru: "Обновлены данные Datamine для версии 6.3.0."
    },
    changes: [
      {
        section: "OOW",
        tag: "DATA",
        text: {
          en: "Updated Season 23 data, enemy waves, and boss values.",
          ru: "Обновлены данные сезона 23, волны противников и значения боссов."
        }
      },
      {
        section: "Sequential",
        tag: "DATA",
        text: {
          en: "Updated boss stages and calculated scaling values.",
          ru: "Обновлены этапы с боссами и рассчитанные значения масштабирования."
        }
      },
      {
        section: "FCE",
        tag: "DATA",
        text: {
          en: "Added new boss mechanics and refreshed boss cards.",
          ru: "Добавлены новые механики боссов и обновлены карточки."
        }
      },
      {
        section: "Items",
        tag: "DATA",
        text: {
          en: "Updated Gacha and MMO item databases.",
          ru: "Обновлены базы предметов Gacha и MMO."
        }
      },
      {
        section: "Multype",
        tag: "DATA",
        text: {
          en: "Updated Multype data from the latest full game scan.",
          ru: "Обновлены данные Multype по результатам последнего полного сканирования игры."
        }
      }
    ]
  },
  {
    version: "6.2.5",
    date: "14.08.2026",
    client: "Korea Dev 2",
    clientRu: "Корея Dev 2",
    summary: {
      en: "Small data and site update.",
      ru: "Небольшое обновление данных и сайта."
    },
    changes: [
      {
        section: "FCE",
        tag: "DATA",
        text: {
          en: "Added missing boss descriptions and updated the boss list.",
          ru: "Добавлены отсутствующие описания боссов и обновлён список боссов."
        }
      },
      {
        section: "OOW",
        tag: "DATA",
        text: {
          en: "Updated season data and buff descriptions.",
          ru: "Обновлены данные сезонов и описания усилений."
        }
      },
      {
        section: "Items",
        tag: "FIX",
        text: {
          en: "Fixed several item names and mappings.",
          ru: "Исправлены несколько названий и сопоставлений предметов."
        }
      },
      {
        section: "Site",
        tag: "FIX",
        text: {
          en: "Small layout and localization fixes.",
          ru: "Небольшие исправления макета и локализации."
        }
      }
    ]
  },
  {
    // Project history before and alongside the game-version entries; shown last as the starting point.
    version: "hub",
    label: { en: "Legacy → Hub", ru: "Легаси → Хаб" },
    history: true,
    date: "08–10.2026",
    client: "Project history",
    clientRu: "История проекта",
    summary: {
      en: "The static legacy archive, whose data was partly maintained by hand, became ToF Hub: a site with Info, Tools and Datamine sections, fully automated game-data pipelines, player rankings and its own capture app.",
      ru: "Статический легаси-архив с наполовину ручными данными превратился в ToF Hub: сайт с разделами Инфо, Инструменты и Датамайн, полностью автоматическими пайплайнами игровых данных, рейтингом игроков и собственным приложением захвата."
    },
    changes: [
      {
        section: "Data pipeline",
        tag: "DATA",
        text: {
          en: "Static, partly hand-edited JSON files were replaced by automated pipelines for everything the site shows. A portable exporter extracts tables and media from an installed client; shared processors and generators build EN/RU and client-language data, WebP media and update packages, and completeness checks stop an update when data is missing instead of filling gaps by hand.",
          ru: "Статические, частично отредактированные вручную JSON заменены автоматическими пайплайнами для всего, что показывает сайт. Portable-экспортёр извлекает таблицы и медиа из установленного клиента; общие процессоры и генераторы собирают данные EN/RU и на языках клиента, WebP-медиа и пакеты обновлений, а проверки полноты останавливают обновление, если данных не хватает, вместо ручного заполнения пробелов."
        }
      },
      {
        section: "Info",
        tag: "FEATURE",
        text: {
          en: "Simulacra and weapons, matrices, relics, pets, food, cosmetics and art moved from legacy pages to new catalogs with separate Gacha and MMO data, search, filters, detail cards and character change history.",
          ru: "Симулякры и оружие, матрицы, реликвии, питомцы, еда, косметика и арты перенесены со страниц легаси в новые каталоги: раздельные данные Gacha и MMO, поиск, фильтры, подробные карточки и история изменений персонажей."
        }
      },
      {
        section: "Datamine",
        tag: "DATA",
        text: {
          en: "Origin of War, bosses, Bygone, Sequential, Handbook, Multype and items carried over from the archive and are now generated from game tables: seasons, floors, wave rosters, effects and stat calculations. Team raids were added later as a new section.",
          ru: "Origin of War, боссы, Bygone, Sequential, справочник, Multype и предметы перенесены из архива и теперь генерируются из игровых таблиц: сезоны, этажи, составы волн, эффекты и расчёты характеристик. Позже добавлен новый раздел командных рейдов."
        }
      },
      {
        section: "Ranking",
        tag: "FEATURE",
        text: {
          en: "Player and gear rankings were built from scratch: Global Roll Value scoring for every element and element pair, DPS, healer and tank boards, regions, verified own profiles and a Pioneer dataset, backed by a player database, a processing queue and cached boards.",
          ru: "С нуля создан рейтинг игроков и гира: оценка Global Roll Value для каждой стихии и пары стихий, таблицы DPS, хилеров и танков, регионы, подтверждённые собственные профили и набор Pioneer — на основе базы игроков, очереди обработки и кэша таблиц."
        }
      },
      {
        section: "Live Capture",
        tag: "FEATURE",
        text: {
          en: "ToF Hub Live Capture, a portable Windows app, reads the build card, pull history and other players' profiles from the game's network traffic and saves them as sealed files that the site verifies on import.",
          ru: "ToF Hub Live Capture — portable-приложение для Windows: читает карточку билда, историю круток и профили других игроков из сетевого трафика игры и сохраняет их в защищённые файлы, которые сайт проверяет при импорте."
        }
      },
      {
        section: "Tools",
        tag: "FEATURE",
        text: {
          en: "Build cards with Global and MMO variants and PNG export, a gear optimizer with personal roll values and Titan transfer, the Wish Tracker with pity, 50/50 and a pull simulator, and the squad and raid Comp showcase.",
          ru: "Карточки билдов в вариантах Global и MMO с экспортом в PNG, оптимайзер гира с персональным PRV и переносом титана, трекер круток с гарантом, 50/50 и симулятором, а также конструктор составов отрядов и рейдов."
        }
      },
      {
        section: "Hub & Site",
        tag: "UI",
        text: {
          en: "A main hub with a game-version tracker and patcher download, section hubs, revised navigation and English and Russian interfaces.",
          ru: "Главный хаб с трекером версий игры и скачиванием патчера, хабы разделов, переработанная навигация и интерфейс на русском и английском."
        }
      }
    ]
  }
];
