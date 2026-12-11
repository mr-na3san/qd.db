# README sample output

Generated: 2026-12-11T13:48:00.993Z
Node: v22.23.5
Samples: 11

## Sample 1

```
(no output)
```

## Sample 2

```
{ name: 'Ahmed', age: 25, city: 'Cairo' }
[ 'Buy milk' ] 1
100
[ { key: 'user:1', name: 'Ahmed', age: 25, city: 'Cairo' } ]
```

## Sample 3

```
v
```

## Sample 4

```
{ name: 'Ahmed' }
missing
[ 'milk', 'eggs' ]
[ 'eggs' ]
5 3
[ 'a', 'b' ]
[ 'user:1' ]
[
  { key: 'user:1', value: { name: 'Ahmed' } },
  { key: 'todos', value: [ 'eggs' ] },
  { key: 'visits', value: 3 },
  { key: 'a', value: 1 },
  { key: 'b', value: 2 }
]
stream user:1
stream todos
stream visits
stream a
stream b
false
```

## Sample 5

```
value
1
0
value
```

## Sample 6

```
3
true
queued
```

## Sample 7

```
70 80
TransactionError transfer rejected
70
```

## Sample 8

```
set user:1 { name: 'Ahmed' }
delete user:1 undefined
deleted user:1
0
```

## Sample 9

```
[
  { key: 'user:1', name: 'Ahmed', age: 30, city: 'Cairo' },
  { key: 'user:2', name: 'Sara', age: 22, city: 'Giza' }
]
[ 'Ahmed', 'Sara', 'Omar' ]
[
  { key: 'user:1', name: 'Ahmed' },
  { key: 'user:2', name: 'Sara' },
  { key: 'user:3', name: 'Omar' }
]
3 true
{ key: 'user:3', name: 'Omar', age: 17, city: 'Cairo' }
```

## Sample 10

```
1 true
1 false
1
```

## Sample 11

```
InvalidKey Key must be a non-empty string
true true
InvalidNumberError
```
