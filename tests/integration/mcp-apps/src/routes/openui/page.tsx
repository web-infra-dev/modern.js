import { example } from '../../../shared/product';
import ProductCard from '../../components/ProductCard';

export default function Page() {
  return (
    <main>
      <pre>{example}</pre>
      <ProductCard ui={example} />
    </main>
  );
}
