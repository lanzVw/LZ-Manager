let count = 0;
document.getElementById('counter-btn').addEventListener('click', () => {
  document.getElementById('count').textContent = String(++count);
});

document.getElementById('search').addEventListener('input', (e) => {
  const q = e.target.value.toLowerCase();
  document.querySelectorAll('#task-list li').forEach((li) => {
    li.style.display = li.textContent.toLowerCase().includes(q) ? '' : 'none';
  });
});
