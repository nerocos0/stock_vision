from datetime import datetime

def fetch_all_pages(fetch_page, symbol, interval, lower_bound, upper_bound, step, limit):
    """
    Универсальная пагинация.
    """

    all_bars = []
    current_upper = upper_bound

    while current_upper > lower_bound:
        bars = fetch_page(symbol, interval, lower_bound, current_upper, limit)
        if not bars:
            break

        all_bars.extend(bars)

        if len(bars) < limit:
            break

        oldest_str = bars[-1]['datetime']
        if isinstance(oldest_str, str):
            oldest = datetime.fromisoformat(oldest_str.replace('Z', '+00:00'))
        else:
            oldest = oldest_str
        current_upper = oldest - step

    return all_bars