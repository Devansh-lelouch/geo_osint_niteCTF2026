'use strict';

const SOLVED_STORAGE_KEY = 'nitectf-solved-v1';

function getSolvedChallenges() {
    try {
        return new Set(JSON.parse(localStorage.getItem(SOLVED_STORAGE_KEY) || '[]'));
    } catch (err) {
        console.warn('Could not load challenge progress', err);
        return new Set();
    }
}

async function setCards() {
    let data;
    try {
        const res = await fetch('/challs.json');
        if (!res.ok) return;
        data = await res.json();
    } catch (err) {
        console.error('Failed to load challenges', err);
        return;
    }

    const container = document.getElementById('competitions');
    const solved = getSolvedChallenges();
    for (const challs of Object.values(data)) {
        const section = document.createElement('div');
        section.className = 'chall-select';
        const cards = document.createElement('div');
        cards.className = 'cards';

        for (const [name, config] of Object.entries(challs)) {
            const card = document.createElement('a');
            card.className = 'chall-card';
            card.href = '/' + encodeURIComponent(config.id);

            const label = document.createElement('span');
            label.textContent = name;
            card.appendChild(label);

            if (solved.has(config.id)) {
                card.classList.add('chall-card-solved');
                card.setAttribute('aria-label', `${name} (solved)`);
            }
            cards.appendChild(card);
        }
        section.appendChild(cards);
        container.appendChild(section);
    }
}

document.addEventListener('DOMContentLoaded', setCards);
