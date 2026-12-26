import {createRoot} from 'react-dom/client';
import '@fontsource/monocraft/400.css';
import '@fontsource/monocraft/600.css';
import '@fontsource/monocraft/700.css';
import '@fontsource/monocraft/900.css';
import App from './App.tsx';
import './index.css';

createRoot(document.getElementById('root')!).render(<App />);
