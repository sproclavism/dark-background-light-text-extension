import { parseCSSColor } from 'csscolorparser-ts';
import type {
  Runtime,
  ContentScripts,
  Manifest,
  ExtensionTypes,
  Storage,
  WebRequest,
  Tabs,
  Browser,
} from 'webextension-polyfill';
import type {
  ConfiguredPages,
  ConfiguredTabs,
  MethodIndex,
  StylesheetRenderer,
} from '../common/types';
import { MessageAction, is_message } from '../common/types';
import {
  get_prefs,
  set_pref,
  on_prefs_change,
  get_merged_configured_common,
} from '../common/shared';
import type { PrefsWithValues } from '../common/shared';
import { methods } from '../methods/methods-with-stylesheets';
import { relative_luminance, strip_alpha } from '../common/color_utils';
import {
  modify_cors,
  modify_csp,
  toggle_disabled,
  version_lt,
} from './lib';
import { smart_generate_urls } from '../common/smart-generate-urls';
import * as base_style from '../methods/stylesheets/base';

declare const browser: Browser;

// Derive a "site" key from a tab URL: the broadest http(s) entry the toolbar
// pop-up would offer for it, which is the registrable domain (so all
// subdomains and paths of the site are covered), or the bare hostname when
// there is none (IP addresses, single-label hosts like "localhost", etc.).
function get_site_key(url_str: string): string | null {
  try {
    const url_obj = new URL(url_str);
    if (url_obj.protocol !== 'http:' && url_obj.protocol !== 'https:') {
      return null;
    }
    const urls = smart_generate_urls(url_str);
    return urls[urls.length - 1] ?? null;
  } catch (e) {
    console.error(e);
    return null;
  }
}

const platform_info: Promise<Runtime.PlatformInfo> =
  'getPlatformInfo' in browser.runtime
    ? browser.runtime.getPlatformInfo()
    : Promise.reject();

const configured_private: ConfiguredPages = {};
const configured_tabs: ConfiguredTabs = {};
// What tabs / private sites were configured to before the toggle hotkeys
// disabled them, so toggling again restores it. Non-private sites use the
// SITE_TOGGLE_MEMORY_KEY in storage.local instead, so it survives restarts.
const tab_toggle_memory: ConfiguredTabs = {};
const private_site_toggle_memory: ConfiguredPages = {};
const SITE_TOGGLE_MEMORY_KEY = 'site_toggle_memory';
function get_merged_configured(): Promise<ConfiguredPages> {
  return get_merged_configured_common(() =>
    Promise.resolve(configured_private),
  );
}
browser.tabs.onRemoved.addListener(async (tabId) => {
  try {
    if (Object.keys(configured_private).length > 0) {
      for (const tab of await browser.tabs.query({})) {
        if (tab.incognito) {
          return;
        }
      }
      for (const url of Object.keys(configured_private)) {
        delete configured_private[url];
      }
      for (const url of Object.keys(private_site_toggle_memory)) {
        delete private_site_toggle_memory[url];
      }
      send_prefs({});
    }
    if (Object.prototype.hasOwnProperty.call(configured_tabs, tabId)) {
      delete configured_tabs[tabId];
    }
    delete tab_toggle_memory[tabId];
  } catch (e) {
    console.error(e);
  }
});

function process_stylesheet(
  sheet: StylesheetRenderer,
  is_toplevel: boolean,
  // it's not very nice to make callers of the function query prefs themselves
  // however, this enables them to cache the value
  prefs: PrefsWithValues,
) {
  const is_darkbg =
    relative_luminance(
      strip_alpha(parseCSSColor(prefs.default_background_color as string)!),
    )
    < relative_luminance(
      strip_alpha(parseCSSColor(prefs.default_foreground_color as string)!),
    );
  return sheet.render({
    default_foreground_color: prefs.default_foreground_color as string,
    default_background_color: prefs.default_background_color as string,
    default_link_color: prefs.default_link_color as string,
    default_visited_color: prefs.default_visited_color as string,
    default_active_color: prefs.default_active_color as string,
    default_selection_color: prefs.default_selection_color as string,
    is_toplevel,
    is_darkbg,
  });
}

browser.runtime.onMessage.addListener(
  async (message: unknown, sender: Runtime.MessageSender): Promise<unknown> => {
    try {
      if (!is_message(message)) {
        console.error('bad message!', message);
        return;
      }
      switch (message.action) {
        case MessageAction.QUERY_TAB_ID:
          return sender.tab?.id;
        case MessageAction.INSERT_CSS:
          return await browser.tabs.insertCSS(sender.tab?.id, {
            code: message.code,
            frameId: sender.frameId,
            cssOrigin: 'user',
            runAt: 'document_start',
          });
        case MessageAction.REMOVE_CSS:
          return await browser.tabs.removeCSS(sender.tab?.id, {
            code: message.code,
            frameId: sender.frameId,
            cssOrigin: 'user',
            runAt: 'document_start',
          });
        case MessageAction.QUERY_BASE_STYLE:
          return process_stylesheet(base_style, true, await get_prefs());
        case MessageAction.GET_CONFIGURED_PRIVATE:
          return configured_private;
        case MessageAction.SET_CONFIGURED_PRIVATE:
          if (message.value === null) {
            delete configured_private[message.key];
          } else {
            configured_private[message.key] = message.value;
          }
          send_prefs({});
          break;
        case MessageAction.GET_MY_TAB_CONFIGURATION:
        case MessageAction.GET_TAB_CONFIGURATION: {
          const tab_id =
            message.action === MessageAction.GET_MY_TAB_CONFIGURATION
              ? sender.tab?.id
              : message.tab_id;
          if (
            tab_id !== undefined
            && Object.prototype.hasOwnProperty.call(configured_tabs, tab_id)
          ) {
            return configured_tabs[tab_id];
          }
          return false;
        }
        case MessageAction.SET_CONFIGURED_TAB:
          if (message.value === null) {
            if (
              Object.prototype.hasOwnProperty.call(configured_tabs, message.key)
            ) {
              delete configured_tabs[message.key];
            }
          } else {
            configured_tabs[message.key] = message.value;
          }
          send_prefs({});
          break;
        case MessageAction.OPEN_OPTIONS_PAGE:
          // while runtime.openOptionsPage() works from browserAction page script,
          // due to bug 1414917 it behaves unintuitive on Fennec so here is a workaround
          if ((await platform_info).os === 'android') {
            setTimeout(() => browser.runtime.openOptionsPage(), 500);
          } else {
            browser.runtime.openOptionsPage();
          }
          break;
        case MessageAction.IS_COMMANDS_UPDATE_AVAILABLE:
          return (
            Object.prototype.hasOwnProperty.call(browser, 'commands')
            && Object.prototype.hasOwnProperty.call(browser.commands, 'update')
          );
        case MessageAction.QUERY_PARENT_METHOD_NUMBER:
          if (sender.frameId === 0) {
            console.error(
              'Top-level frame requested some info about its parent. That should not happen. The sender is:',
              sender,
            );
            return await get_prefs('default_method');
          }
          return await browser.tabs.sendMessage(
            sender.tab!.id!,
            { action: MessageAction.GET_METHOD_NUMBER },
            { frameId: 0 },
          );
        default:
          console.error('bad message 2!', message);
          break;
      }
    } catch (e) {
      console.error(e);
      throw e;
    }
    // actions handled with `break` above answer with no value
    return undefined;
  },
);

const prev_scripts: ContentScripts.RegisteredContentScript[] = [];
async function send_prefs(changes: { [s: string]: Storage.StorageChange }) {
  prev_scripts.forEach((cs) => cs.unregister());
  prev_scripts.length = 0;
  const from_manifest = (
    browser.runtime.getManifest() as Manifest.WebExtensionManifest
  ).content_scripts![0];
  const new_data: ContentScripts.RegisteredContentScriptOptions = {
    matches: ['<all_urls>'],
  };
  const rendered_stylesheets: { [key: string]: string } = {};
  const prefs = await get_prefs();
  for (const css_renderer of new Set(
    Object.values(methods)
      .map((m) => m.stylesheets)
      .flat(),
  )) {
    rendered_stylesheets[`${css_renderer.name}_iframe`] = process_stylesheet(
      css_renderer,
      false,
      prefs,
    );
    rendered_stylesheets[`${css_renderer.name}_toplevel`] = process_stylesheet(
      css_renderer,
      true,
      prefs,
    );
  }
  const code = `
        if (typeof content_script_state === 'undefined') { /* #226 part 1 workaround */
            window.content_script_state = 'registered_content_script_first';
        }

        window.prefs = ${JSON.stringify(await get_prefs())};
        window.merged_configured = ${JSON.stringify(
          await get_merged_configured(),
        )};
        window.configured_tabs = ${JSON.stringify(configured_tabs)};
        window.rendered_stylesheets = ${JSON.stringify(rendered_stylesheets)};
        if (window.content_script_state !== 'registered_content_script_first') { /* #226 part 1 workaround */
            window.do_it(${JSON.stringify(changes)});
        }
    `;
  for (const key of Object.keys(from_manifest)) {
    if (key === 'js') {
      new_data.js = [{ code }];
    } else {
      // convert to camelCase
      const new_key = key
        .split('_')
        .map((el, index) =>
          index === 0 ? el : el.charAt(0).toUpperCase() + el.slice(1),
        )
        .join('');
      (new_data as any)[new_key] = (from_manifest as any)[key];
    }
  }
  prev_scripts.push(await browser.contentScripts.register(new_data));

  // same for already loaded pages
  const new_data_for_tabs: ExtensionTypes.InjectDetails = { code };
  for (const key of Object.keys(new_data)) {
    if (['allFrames', 'matchAboutBlank', 'runAt'].indexOf(key) >= 0) {
      (new_data_for_tabs as any)[key] = (new_data as any)[key];
    }
  }
  for (const tab of await browser.tabs.query({})) {
    browser.tabs.executeScript(tab.id, new_data_for_tabs);
  }
}
send_prefs({});
on_prefs_change(send_prefs);

// Automatically toggle the global "enabled" preference to follow the
// browser/system theme when the user opts in via "auto_switch_by_theme".
const dark_theme_media_query = window.matchMedia(
  '(prefers-color-scheme: dark)',
);
async function apply_auto_switch_by_theme() {
  if (!(await get_prefs('auto_switch_by_theme'))) {
    return;
  }
  const should_be_enabled = dark_theme_media_query.matches;
  if ((await get_prefs('enabled')) !== should_be_enabled) {
    await set_pref('enabled', should_be_enabled);
  }
}
dark_theme_media_query.addEventListener('change', () => {
  apply_auto_switch_by_theme().catch((e) => console.error(e));
});
on_prefs_change((changes) => {
  if (
    Object.prototype.hasOwnProperty.call(changes, 'auto_switch_by_theme')
    && changes.auto_switch_by_theme.newValue
  ) {
    apply_auto_switch_by_theme().catch((e) => console.error(e));
  }
});
apply_auto_switch_by_theme().catch((e) => console.error(e));

if (Object.prototype.hasOwnProperty.call(browser, 'commands')) {
  // Toggle `key` in `configured` between Disabled and its previous value,
  // using `memory` to remember that previous value. Mutates both in place.
  const apply_toggle = <K extends string | number>(
    configured: { [key in K]?: MethodIndex },
    memory: { [key in K]?: MethodIndex },
    key: K,
  ) => {
    const { value, remembered } = toggle_disabled(configured[key], memory[key]);
    if (value === undefined) {
      delete configured[key];
    } else {
      configured[key] = value;
    }
    if (remembered === undefined) {
      delete memory[key];
    } else {
      memory[key] = remembered;
    }
  };
  browser.commands.onCommand.addListener(async (name) => {
    try {
      let current_tab: Tabs.Tab;
      switch (name) {
        case 'global_toggle_hotkey':
          set_pref('enabled', !(await get_prefs('enabled')));
          break;
        case 'tab_toggle_hotkey':
          [current_tab] = await browser.tabs.query({
            currentWindow: true,
            active: true,
          });
          apply_toggle(configured_tabs, tab_toggle_memory, current_tab.id!);
          send_prefs({});
          break;
        case 'site_toggle_hotkey': {
          [current_tab] = await browser.tabs.query({
            currentWindow: true,
            active: true,
          });
          const site_key = current_tab.url
            ? get_site_key(current_tab.url)
            : null;
          if (!site_key) {
            console.warn(
              'site_toggle_hotkey: could not determine a site for',
              current_tab.url,
            );
            break;
          }
          if (current_tab.incognito) {
            // don't persist configuration for private tabs
            apply_toggle(
              configured_private,
              private_site_toggle_memory,
              site_key,
            );
            send_prefs({});
          } else {
            const configured_pages = await get_prefs('configured_pages');
            const memory = ((
              await browser.storage.local.get({ [SITE_TOGGLE_MEMORY_KEY]: {} })
            )[SITE_TOGGLE_MEMORY_KEY] ?? {}) as ConfiguredPages;
            apply_toggle(configured_pages, memory, site_key);
            // a single write so on_prefs_change (which re-injects the
            // scripts) fires only once
            await browser.storage.local.set({
              configured_pages,
              [SITE_TOGGLE_MEMORY_KEY]: memory,
            });
          }
          break;
        }
        default:
          console.error('bad command');
          break;
      }
    } catch (e) {
      console.error(e);
    }
  });
}

get_prefs('do_not_set_overrideDocumentColors_to_never').then((val) => {
  if (!val) {
    // The extension can barely do anything when overrideDocumentColors == always
    // or overrideDocumentColors == high-contrast-only is set and high contrast mode is in use
    browser.browserSettings.overrideDocumentColors
      .set({ value: 'never' })
      .catch((error) => console.error(error));
  }
});

browser.runtime.onInstalled.addListener((details) => {
  if (
    details.reason === 'install'
    || (details.reason === 'update'
      && details.previousVersion
      && version_lt(details.previousVersion, '0.7.6'))
  ) {
    browser.webRequest.handlerBehaviorChanged();
  }
});

browser.webRequest.onHeadersReceived.addListener(
  (details) => {
    try {
      return {
        responseHeaders: details.responseHeaders!.map(modify_csp),
      };
    } catch (e) {
      console.error(e);
      return {};
    }
  },
  {
    urls: ['<all_urls>'],
    types: ['main_frame'],
  },
  ['blocking', 'responseHeaders'],
);

function is_probably_service_worker(
  details: WebRequest.OnHeadersReceivedDetailsType,
): boolean {
  if (!details.originUrl) {
    return false;
  }
  const origin_url = new URL(details.originUrl);
  // likely a request from Service Worker
  return (
    details.type === 'xmlhttprequest'
    && details.tabId === -1
    && (origin_url.protocol === 'https:'
      || origin_url.hostname === 'localhost'
      || origin_url.hostname === '127.0.0.1'
      || origin_url.hostname === '[::1]')
  );
}

function get_content_type(
  headers?: WebRequest.HttpHeaders,
): string | undefined {
  return headers?.find((h) => h.name.toLowerCase() === 'content-type')?.value;
}

browser.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (
      details.type === 'stylesheet'
      || (is_probably_service_worker(details)
        && get_content_type(details.responseHeaders)?.startsWith('text/css'))
    ) {
      try {
        return {
          responseHeaders: modify_cors(details.responseHeaders!, details),
        };
      } catch (e) {
        console.error(e);
        return {};
      }
    }
    return {};
  },
  {
    urls: ['<all_urls>'],
    types: ['stylesheet', 'xmlhttprequest'],
  },
  ['blocking', 'responseHeaders'],
);
