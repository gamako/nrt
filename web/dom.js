// 画面の部品を取り出す・作る

export const $ = (id) => document.getElementById(id);
export const make = (tag, c = "") => {
  const e = document.createElement(tag);
  if (c) e.className = c;
  return e;
};
