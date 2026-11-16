import type { AcademicProgram } from './program';

export interface FacultyProps {
  id?: string;
  name: string;
  slug: string;
  hexColor: string;
  isActive: boolean;
  createdAt?: Date;
  programs?: AcademicProgram[];
}

export class Faculty {
  readonly id?: string;
  readonly name: string;
  readonly slug: string;
  readonly hexColor: string;
  readonly isActive: boolean;
  readonly createdAt?: Date;
  readonly programs: AcademicProgram[];

  constructor(props: FacultyProps) {
    this.id = props.id;
    this.name = props.name;
    this.slug = props.slug;
    this.hexColor = props.hexColor;
    this.isActive = props.isActive;
    this.createdAt = props.createdAt;
    this.programs = props.programs ? [...props.programs] : [];
  }
}
