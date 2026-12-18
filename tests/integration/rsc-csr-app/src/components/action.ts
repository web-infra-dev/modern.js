'use server';
import 'server-only';
import { getCountState, setCountState } from './ServerState';

export async function greet(_name: string) {
  return 'Hi';
}

export async function increment(num: number) {
  const currentNum = getCountState();
  setCountState(currentNum + num);
  return currentNum + num;
}

export async function incrementByForm(previous: number, formData: FormData) {
  const amount = Number(formData.get('count'));
  setCountState(getCountState() + amount);
  return previous + amount;
}
