import { example } from '../shared/product';
import Card from './Card';

export default function App() {
  return (
    <main style={{ maxWidth: 360, margin: '48px auto' }}>
      <pre>{example}</pre>
      <Card ui={example} />
    </main>
  );
}
