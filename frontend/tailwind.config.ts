/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  // dark: styles apply inside .editor-dark only, which the editor sets for CT
  // scans; the system's dark mode does not change the app.
  darkMode: ['selector', '.editor-dark'],
  theme: {
    extend: {
      colors: {
        // Annotate HQ palette.
        // brand = primary (slate-blue #36424e), accent = #c19c82, surface = #b1a487
        brand: {
          50: '#f3f5f6',
          100: '#e4e7ea',
          200: '#c8ced4',
          300: '#a3acb6',
          400: '#6f7c8a',
          500: '#4a5765',
          600: '#36424e',
          700: '#2c3640',
          800: '#222a32',
          900: '#181d23',
        },
        accent: {
          50: '#faf6f2',
          100: '#f3eae0',
          200: '#e6d4c2',
          300: '#d8bda3',
          400: '#cdac90',
          500: '#c19c82',
          600: '#a98061',
          700: '#8a684c',
          800: '#6d513c',
          900: '#503c2c',
        },
        surface: {
          DEFAULT: '#b1a487',
          50: '#f7f5f0',
          100: '#efebe1',
          200: '#ded5c3',
          300: '#cabd9f',
          400: '#b1a487',
          500: '#9c8e6f',
          600: '#82765b',
          700: '#665d48',
          800: '#4b4536',
          900: '#332f25',
        },
      },
    },
  },
  plugins: [],
};
