---
'neode': minor
---
Model reads validate `order` against the model's declared properties (all / get / paginate / withinDistance, Repository `findAll` / `findAllByIds`, `load()` / `related().orderBy()`, eager with-spec `order`, projection reads). An undeclared key — a typo, a relationship key, a hostile string — throws the usual `Unknown property … did you mean …` error instead of being quoted and silently sorting every row by null. Order by an undeclared property or expression with `neode.query().orderBy(...)`.
