import { createLibrary, defineComponent } from '@openuidev/react-lang';
import { z } from 'zod';

const Product = defineComponent({
  name: 'Product',
  description: '展示商品名称和人民币价格，价格单位为元。',
  props: z.object({ name: z.string().min(1), price: z.number().nonnegative() }),
  component: ({ props }) => (
    <article style={{ padding: 16, fontFamily: 'system-ui' }}>
      <strong>{props.name}</strong>
      <div style={{ fontSize: 24, color: '#0b8067' }}>¥{props.price}</div>
    </article>
  ),
});

export const library = createLibrary({
  root: Product.name,
  components: [Product],
});
export const example = 'root = Product("降噪耳机", 299)';
