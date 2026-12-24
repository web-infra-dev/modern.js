declare global {
  interface Window {
    __pre_entry_flag?: number;
  }
}

window.__pre_entry_flag = (window.__pre_entry_flag ?? 0) + 1;

export {};
