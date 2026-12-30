import { useId } from 'react';

function Field({ name }: { name: string }) {
  const id = useId();
  return (
    <>
      <label htmlFor={id}>{name}</label>
      <input id={id} name={name} />
      <button
        type="button"
        onClick={() => document.getElementById(id)?.focus()}
      >
        Edit {name}
      </button>
    </>
  );
}

export default function Page() {
  return (
    <main>
      <Field name="title" />
      <ul>
        {['a', 'b', 'c'].map(name => (
          <li key={name}>
            <Field name={name} />
          </li>
        ))}
      </ul>
    </main>
  );
}
