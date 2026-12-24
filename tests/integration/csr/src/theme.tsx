import { RuntimeContext, type RuntimePlugin } from '@modern-js/runtime';
import { createContext, useContext } from 'react';

export const ThemeContext = createContext<string | undefined>(undefined);

export const accountTheme: RuntimePlugin = {
  name: 'account-theme',
  setup(api) {
    api.onBeforeRender(async context => {
      const response = await fetch('/account-preferences.json');
      const { theme } = await response.json();
      context.theme = theme;
    });
    api.wrapRoot(
      App =>
        function ThemeProvider(props) {
          const { theme } = useContext(RuntimeContext);
          return (
            <ThemeContext.Provider
              value={typeof theme === 'string' ? theme : undefined}
            >
              <App {...props} />
            </ThemeContext.Provider>
          );
        },
    );
  },
};
