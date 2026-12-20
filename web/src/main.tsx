import { render } from '@solidjs/web';
import './ui/tokens.css';

function App() {
  return (
    <main>
      <h1>Communico Admin</h1>
    </main>
  );
}

const root = document.getElementById('app');
if (root) render(App, root);
